import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime
from decimal import Decimal
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import update

from server.portfolio import Fill, portfolio, record_fill
from server.portfolio_cash import CashMovement, record_movement
from server.portfolio_corrections import CorrectTrade, correct_trade
from server.portfolio_distributions import (
    DistributionInput,
    list_distributions,
    preview_distribution,
    record_distribution,
)
from server.portfolio_sessions import trade_links
from server.store import Store


class DistributionLedgerTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.store = Store("sqlite:///" + (Path(work.name) / "broker.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        record_movement(
            self.store,
            "opening",
            CashMovement(
                mode="offline", date="2026-11-02", kind="opening", amount=10000, note="账户期初"
            ),
        )
        self.symbol = "601398.SH"
        self.make = lambda **overrides: DistributionInput(
            **(
                {
                    "mode": "offline",
                    "symbol": self.symbol,
                    "recordDate": "2026-11-04",
                    "creditDate": "2026-11-10",
                    "cashAmount": "1.00",
                    "bonusShares": 2,
                    "reference": "broker-1",
                }
                | overrides
            )
        )

    def trade(self, key, strategy, side, day, qty):
        fill = Fill(
            mode="offline",
            symbol=self.symbol,
            strategy=strategy,
            side=side,
            date=day,
            time="10:00",
            quantity=qty,
            price=10,
            fees=0,
        )
        return record_fill(self.store, key, fill)

    def read(self, day="2026-11-10", **kw):
        return portfolio(self.store, "offline", date.fromisoformat(day), **kw)

    def test_proportional_rounding_is_stable_and_only_actual_cash_is_booked(self):
        for s in ["C", "B", "A"]:
            self.trade(s, s, "buy", "2026-11-03", 100)
        before = datetime.now(UTC)
        receipt = record_distribution(self.store, "key", self.make())
        parts = receipt["allocations"]
        self.assertEqual(
            [(a["strategy"], a["cashAmount"], a["bonusShares"]) for a in parts],
            [("A", "0.34", 1), ("B", "0.33", 1), ("C", "0.33", 0)],
        )
        self.assertEqual(self.read(known_at=before)["account"]["cash"], 7000)
        self.assertEqual(self.read("2026-11-09")["distributions"], [])
        report = self.read()
        self.assertEqual(report["account"]["cash"], 7001)
        self.assertEqual(report["account"]["netFunding"], 10000)
        self.assertEqual(report["totals"]["realized"], 1)
        self.assertEqual(report["positions"][0]["quantity"], 302)
        self.assertEqual(report["positions"][0]["cost"], 3000)
        self.assertEqual(report["strategyPositions"][0]["sellableQuantity"], 101)
        self.assertEqual(len(report["trades"]), 3)
        self.assertEqual(len(report["account"]["cashFlows"]), 1)
        self.assertEqual(list_distributions(self.store, "tushare", date(2026, 11, 10))["total"], 0)
        self.assertEqual(
            list_distributions(self.store, "offline", date(2026, 11, 10), known_at=before)["total"],
            0,
        )

    def test_sale_and_reopening_after_register_keep_rights_with_original_session(self):
        original = self.trade("buyA", "A", "buy", "2026-11-03", 100)
        self.trade("buyB", "B", "buy", "2026-11-03", 200)
        self.trade("soldA", "A", "sell", "2026-11-05", 100)
        reopened = self.trade("openB", "A", "buy", "2026-11-06", 30)
        event = record_distribution(self.store, "cash-and-shares", self.make(bonusShares=30))
        a = event["allocations"][0]
        self.assertNotEqual(original["sessionId"], reopened["sessionId"])
        self.assertEqual(
            (a["recordShares"], a["sessionId"], a["cycleId"], a["bonusShares"]),
            (100, original["sessionId"], original["id"], 10),
        )
        self.assertEqual(
            (a["creditSessionId"], a["creditCycleId"]), (reopened["sessionId"], reopened["id"])
        )
        sale = self.trade("sell-credited", "A", "sell", "2026-11-10", 40)
        self.assertEqual(sale["sessionId"], reopened["sessionId"])
        self.assertEqual(self.read()["strategyPositions"][0]["realized"], 100.33)
        with self.assertRaises(HTTPException):
            self.trade("oversell", "A", "sell", "2026-11-10", 1)

    def test_closed_and_archived_source_retains_rights_and_credited_stock_can_be_sold(self):
        original = self.trade("buy", "A", "buy", "2026-11-03", 100)
        self.trade("sold", "A", "sell", "2026-11-05", 100)
        self.store.archive_session(original["sessionId"])
        expected = preview_distribution(self.store, self.make())["allocations"]
        receipt = record_distribution(self.store, "key", self.make(), expected_allocations=expected)
        a = receipt["allocations"][0]
        self.assertEqual(a["sessionId"], original["sessionId"])
        self.assertNotEqual(a["creditSessionId"], original["sessionId"])
        self.assertNotEqual(a["cycleId"], a["creditCycleId"])
        self.assertEqual(
            self.trade("sell-bonus", "A", "sell", "2026-11-10", 2)["sessionId"],
            a["creditSessionId"],
        )
        self.assertEqual(self.read()["account"]["cash"], 10021)

    def test_prior_rights_are_protected_on_backfill_amendment_and_other_distributions(self):
        original = self.trade("A", "A", "buy", "2026-11-03", 100)
        record_distribution(self.store, "receipt", self.make())
        for day in ["2026-11-03", "2026-11-04"]:
            with self.assertRaises(HTTPException):
                self.trade("backfill", "B", "buy", day, 5)
        with self.assertRaises(HTTPException):
            correct_trade(
                self.store,
                original["id"],
                "void",
                CorrectTrade(expectedRevision=1, reason="test", replacement=None),
            )
        with self.assertRaises(HTTPException):
            record_distribution(
                self.store,
                "earlier",
                self.make(recordDate="2026-11-03", creditDate="2026-11-04", reference="earlier"),
            )
        self.assertEqual(self.read()["positions"][0]["quantity"], 102)
        # Later rights include shares from the first broker receipt.
        second = record_distribution(
            self.store,
            "later",
            self.make(recordDate="2026-11-10", creditDate="2026-11-11", reference="next"),
        )
        self.assertEqual(second["totalRecordShares"], 102)

    def test_correction_that_changes_the_registration_cycle_but_not_its_quantity_is_rejected(self):
        opening = self.trade("open", "A", "buy", "2026-11-02", 50)
        self.trade("add", "A", "buy", "2026-11-03", 50)
        receipt = record_distribution(self.store, "receipt", self.make())
        replacement = Fill(**{k: opening[k] for k in Fill.model_fields}).model_copy(
            update={"date": date(2026, 11, 4)}
        )
        with self.assertRaises(HTTPException) as conflict:
            correct_trade(
                self.store,
                opening["id"],
                "change-opening",
                CorrectTrade(expectedRevision=1, reason="核实开仓日期", replacement=replacement),
            )
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertEqual(self.read()["distributions"][0], receipt)
        # Prices affect cost, not entitlements or session ownership.
        corrected = replacement.model_copy(
            update={"date": date(2026, 11, 2), "fees": Decimal("2.00")}
        )
        correct_trade(
            self.store,
            opening["id"],
            "correct-fee",
            CorrectTrade(expectedRevision=1, reason="实际手续费", replacement=corrected),
        )
        self.assertEqual(self.read()["positions"][0]["cost"], 1002)

    def test_concurrent_retries_and_alternate_keys_cannot_duplicate_a_broker_entry(self):
        self.trade("buy", "A", "buy", "2026-11-03", 100)
        data = self.make()
        with ThreadPoolExecutor(3) as pool:
            all_results = list(
                pool.map(lambda k: record_distribution(self.store, k, data), ["one", "two", "one"])
            )
        self.assertTrue(all(r == all_results[0] for r in all_results))
        for k, ref in [("one", "new-ref"), ("two", "other-ref"), ("three", "broker-1")]:
            with self.assertRaises(HTTPException):
                record_distribution(self.store, k, self.make(reference=ref, bonusShares=99))
        self.assertEqual(len(self.read()["distributions"]), 1)
        self.assertEqual(self.read()["account"]["cash"], 9001)

    def test_same_day_credit_uses_post_close_and_does_not_compound_co_registered_rights(self):
        first = self.trade("A", "A", "buy", "2026-11-04", 99)
        with self.store._write() as conn:
            conn.execute(
                update(trade_links)
                .where(trade_links.c.trade == first["id"])
                .values(recorded_at="2026-11-04T02:05:00Z")
            )
        data = self.make(creditDate="2026-11-04")
        with self.assertRaises(HTTPException):
            preview_distribution(
                self.store, data, known_at=datetime.fromisoformat("2026-11-04T14:59:59+08:00")
            )
        self.assertEqual(
            preview_distribution(
                self.store, data, known_at=datetime.fromisoformat("2026-11-04T15:00:01+08:00")
            )["effectiveTime"],
            "15:00:00",
        )
        r1 = record_distribution(self.store, "first", data)
        r2 = record_distribution(
            self.store, "second", self.make(reference="co-reg", creditDate="2026-11-04")
        )
        self.assertEqual((r1["totalRecordShares"], r2["totalRecordShares"]), (99, 99))
        self.assertEqual(self.read("2026-11-04")["positions"][0]["quantity"], 103)

    def test_unstamped_legacy_execution_cannot_prove_entitlement_for_a_new_receipt(self):
        first = self.trade("legacy", "未分配", "buy", "2026-11-04", 25)
        with self.store._write() as conn:
            conn.execute(
                update(trade_links)
                .where(trade_links.c.trade == first["id"])
                .values(recorded_at=None)
            )
        for run in (
            lambda: preview_distribution(self.store, self.make()),
            lambda: record_distribution(self.store, "unverified", self.make()),
        ):
            with self.assertRaises(HTTPException) as err:
                run()
            self.assertEqual(err.exception.status_code, 409)
        self.assertFalse(self.read()["distributions"])

    @unittest.skipUnless(os.getenv("RESEARCH_TEST_PG_BIN"), "requires a private PostgreSQL cluster")
    def test_postgres_shared_key_and_broker_reference_are_atomic_and_paginated(self):
        from server.tests.test_research_search import private_pg

        directory = self.enterContext(tempfile.TemporaryDirectory())
        url = self.enterContext(private_pg(directory))
        self.store = Store(url.render_as_string(hide_password=False))
        self.addCleanup(self.store.db.dispose)
        self.trade("buy", "A", "buy", "2026-11-03", 100)
        with ThreadPoolExecutor(4) as pool:
            reports = list(
                pool.map(
                    lambda k: record_distribution(self.store, k, self.make()),
                    ["same", "same", "a", "b"],
                )
            )
        self.assertTrue(all(r == reports[0] for r in reports))
        self.assertEqual(self.read()["positions"][0]["quantity"], 102)
        self.assertEqual(self.read()["account"]["dividendCash"], 1)
        page = list_distributions(self.store, "offline", date(2026, 11, 10), limit=1)
        self.assertEqual(page["rows"], [reports[0]])
        empty = list_distributions(self.store, "offline", date(2026, 11, 10), offset=1, limit=1)
        self.assertEqual((empty["total"], empty["rows"]), (1, []))
