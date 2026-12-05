"""Archived audit opinion receipts on private SQLite and PostgreSQL ledgers; no vendor calls."""

import os
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from sqlalchemy import func, select

from server import position_disclosures as audits, position_risk as risk
from server.portfolio import Fill, fills, ledger_query, record_fill
from server.portfolio_corrections import CorrectTrade, correct_trade
from server.store import Store
from server.tests.test_research_search import private_pg


class DisclosureTests(unittest.TestCase):
    symbol = "601398.SH"
    one = "价值仓"
    two = "低波仓"

    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.now = datetime.fromisoformat("2025-05-06T09:00:00+08:00")
        self.enterContext(patch.object(risk, "_now", side_effect=lambda: self.now))
        self.enterContext(
            patch("server.portfolio_sessions.utc_stamp", side_effect=lambda: risk._stamp(self.now))
        )
        self.raw = {
            "ts_code": self.symbol,
            "ann_date": "20250423",
            "end_date": "20241231",
            "audit_result": "保留意见",
            "audit_fees": None,
            "audit_agency": "甲会计师事务所",
        }

    def start(self, url):
        self.store = Store(url)
        self.addCleanup(self.store.db.dispose)
        self.url = url

    def fill(self, key, strategy=None, mode="tushare", side="buy", session=None):
        return record_fill(
            self.store,
            key,
            Fill(
                mode=mode,
                symbol=self.symbol,
                strategy=strategy or self.one,
                date=self.now.date(),
                time=self.now.strftime("%H:%M"),
                side=side,
                quantity=100,
                price="7.66",
                fees="0",
                sessionId=session,
            ),
        )

    def poll(self, rows=None, **changes):
        rows = [self.raw] if rows is None else rows

        def read(method, symbol, start, end, rid):
            self.assertEqual(symbol, self.symbol)
            canonical = {r["ann_date"] + "/" + r["end_date"]: r for r in rows}
            ordered = [canonical[k] for k in sorted(canonical)]
            return {
                "state": "complete",
                "symbol": symbol,
                "from": start,
                "to": end,
                "source": "tushare-pro",
                "dataset": "fina_audit",
                "requestId": rid or ("audit-" + self.now.isoformat()),
                "availableAt": self.now.isoformat(),
                "dataVersion": risk._hash(ordered),
                "rows": rows,
                "nextCursor": None,
                **changes,
            }

        return audits.poll_symbol(self.store, self.symbol, at=self.now, read=read)

    def view(self, strategy=None, mode="tushare", **kwargs):
        with self.store.db.connect() as conn:
            return audits.read_disclosures(conn, mode, self.symbol, strategy or self.one, **kwargs)

    def advance(self, hours=1):
        self.now += timedelta(hours=hours)

    def test_voided_sale_resumes_held_stock_polling_only_after_correction_receipt(self):
        self.start("sqlite:///" + (self.folder / "correction.db").as_posix())
        opened = self.fill("open")
        self.advance(hours=24)
        sold = self.fill("sell", side="sell", session=opened["sessionId"])
        before = self.now
        self.assertEqual(audits.held_symbols(self.store, before), [])
        self.advance()
        with patch("server.portfolio_corrections.utc_stamp", return_value=risk._stamp(self.now)):
            correct_trade(self.store, sold["id"], "void-sale", CorrectTrade(
                expectedRevision=1, reason="核对交割单，卖出成交重复录入。", replacement=None))
        self.assertEqual(audits.held_symbols(self.store, before), [])
        self.assertEqual(audits.held_symbols(self.store, self.now), [self.symbol])
        self.assertEqual(self.view(known_at=before)["state"], "no_position")
        self.assertEqual(self.view()["state"], "waiting")
        self.assertEqual(self.poll()["state"], "observed")
        self.assertEqual(self.view()["records"][0]["cycleId"], opened["id"])

    def test_exact_opinions(self):
        for v in ["否定意见", "否定意見之查核報告", "审计意见：否定意见", "Adverse Opinion"]:
            self.assertEqual(audits.classify(v), "adverse", v)
        for v in [
            "无法表示意见",
            "無法表示意見",
            "无法发表意见的审计报告",
            "DISCLAIMER OF OPINION",
        ]:
            self.assertEqual(audits.classify(v), "disclaimer", v)
        for v in [
            "无保留意见",
            "非否定意见",
            "保留意見",
            "无法表示意见已消除",
            "无保留意见（非否定意见）",
            "强调事项段",
        ]:
            self.assertIsNone(audits.classify(v), v)

    def test_sqlite(self):
        self.exercise("sqlite:///" + (self.folder / "audit.db").as_posix())

    @unittest.skipUnless(os.environ.get("RESEARCH_TEST_PG_BIN"), "requires private PostgreSQL")
    def test_postgres(self):
        self.exercise(self.enterContext(private_pg(str(self.folder))))

    def exercise(self, url):
        self.start(url)
        offline = self.fill("offline", mode="offline")

        def forbid(*args):
            self.fail("unexpected upstream call")

        self.assertIsNone(audits.poll_symbol(self.store, self.symbol, at=self.now, read=forbid))
        self.assertIsNone(
            audits.poll_symbol(self.store, self.symbol, at=self.now, read=forbid, mode="offline")
        )
        self.assertEqual(self.view(mode="offline")["state"], "offline")
        self.assertEqual(audits.held_symbols(self.store, self.now), [])
        purchase = self.fill("one")
        second = self.fill("two", self.two)
        self.assertEqual(self.view()["state"], "waiting")
        self.assertEqual(audits.held_symbols(self.store, self.now), [self.symbol])
        first_at = self.now
        # Two database clients contend while the first external request is in-flight.
        other = Store(url)
        self.addCleanup(other.db.dispose)
        called, release = threading.Event(), threading.Event()

        def queued(method, symbol, start, end, rid):
            self.assertEqual(method, "POST")
            called.set()
            self.assertTrue(release.wait(8))
            return {"state": "queued", "requestId": "batch-one"}

        with ThreadPoolExecutor(2) as pool:
            a = pool.submit(audits.poll_symbol, self.store, self.symbol, at=self.now, read=queued)
            self.assertTrue(called.wait(8))
            self.assertIsNone(audits.poll_symbol(other, self.symbol, at=self.now, read=forbid))
            release.set()
            self.assertEqual(a.result()["state"], "waiting")
        self.now += timedelta(minutes=1)
        self.assertEqual(self.poll(rows=[self.raw, self.raw])["count"], 1)
        baseline = self.view()["records"][0]
        self.assertIsNone(baseline["classification"])
        self.assertEqual(
            (baseline["cycleId"], baseline["status"], baseline["sessionId"]),
            (purchase["id"], "baseline", purchase["sessionId"]),
        )
        self.assertEqual(self.view(self.two)["records"][0]["sessionId"], second["sessionId"])
        self.assertEqual(self.view(known_at=first_at)["records"], [])
        self.assertEqual(self.view(session_id=second["sessionId"])["records"], [])
        self.assertEqual(self.view(mode="offline", session_id=offline["sessionId"])["records"], [])
        self.assertIsNone(audits.poll_symbol(other, self.symbol, at=self.now, read=forbid))
        self.advance()
        opinion = {**self.raw, "audit_result": "無法表示意見"}
        self.assertEqual(self.poll([opinion])["state"], "observed")
        alert = self.view()["records"][0]
        self.assertEqual(
            (alert["status"], alert["classification"], alert["priorId"]),
            ("alert", "disclaimer", baseline["id"]),
        )
        self.assertEqual(alert["raw"], opinion)
        self.assertEqual(alert["annPrecision"], "day")
        cross = self.view(self.two)["records"][0]
        self.assertNotEqual(cross["alertId"], alert["alertId"])
        self.assertEqual(cross["firstSeenAt"], alert["firstSeenAt"])
        with self.store.db.connect() as conn:
            items = audits.disclosure_overview(
                conn,
                "tushare",
                self.now.date(),
                self.now,
                [
                    {"symbol": self.symbol, "strategy": s, "quantity": 100}
                    for s in (self.one, self.two)
                ],
            )
            self.assertEqual(
                {(i["strategy"], i["kind"]) for i in items},
                {(s, "disclosure_disclaimer") for s in (self.one, self.two)},
            )
            self.assertEqual(
                audits.disclosure_overview(conn, "offline", self.now.date(), self.now, []), []
            )
        self.advance()
        self.poll([opinion])
        self.assertEqual(len(self.view()["records"]), 2)
        self.advance()
        corrected = {**opinion, "audit_fees": "200"}
        self.poll([corrected])
        revised = self.view()["records"][0]
        self.assertEqual(
            (revised["status"], revised["alertId"], revised["relatedAlertId"]),
            ("revised", None, alert["alertId"]),
        )
        self.advance()
        self.assertEqual(
            self.poll(rows=[], state="blocked", reason="permission")["state"], "unauthorized"
        )
        self.assertEqual(self.view()["records"][0], revised)
        self.advance()
        self.assertEqual(self.poll([])["state"], "empty")
        missing = self.view()["records"][0]
        self.assertEqual(
            (missing["status"], missing["raw"], missing["relatedAlertId"]),
            ("missing", corrected, alert["alertId"]),
        )
        self.assertEqual(
            (missing["riskSince"], missing["classification"]), (alert["recordedAt"], "disclaimer")
        )
        self.assertEqual(missing["rawDataVersion"], revised["dataVersion"])
        self.assertEqual(self.view(limit=1)["nextOffset"], 1)
        self.assertEqual(self.view(offset=1, limit=1)["records"], [revised])
        self.advance()
        self.poll([opinion], dataVersion="0" * 64)
        self.assertEqual(self.view()["state"], "failed")
        self.assertEqual(self.view()["records"][0], missing)
        self.advance()
        self.poll([corrected])
        self.assertEqual(self.view()["records"][0]["status"], "restored")
        self.assertIsNone(self.view()["records"][0]["alertId"])
        self.advance()
        self.poll([self.raw])
        withdrawal = self.view()["records"][0]
        self.assertEqual(
            (withdrawal["status"], withdrawal["raw"], withdrawal["classification"]),
            ("withdrawn", self.raw, None),
        )
        self.advance()
        self.assertEqual(self.poll([opinion, corrected])["state"], "failed")
        self.advance()
        self.assertEqual(
            self.poll([self.raw], availableAt=(self.now + timedelta(minutes=1)).isoformat())[
                "state"
            ],
            "failed",
        )
        self.advance()
        self.assertEqual(
            self.poll([], state="unavailable", reason="feed_disabled")["state"], "unconfigured"
        )
        self.advance(14)
        self.assertEqual(self.view()["state"], "stale")
        # Close both positions and reopen only one, with its own session and fresh baseline.
        self.fill("sell-one", side="sell", session=purchase["sessionId"])
        self.fill("sell-two", self.two, side="sell", session=second["sessionId"])
        self.assertEqual(self.view()["state"], "no_position")
        self.assertIsNone(audits.poll_symbol(self.store, self.symbol, at=self.now, read=forbid))
        third = self.fill("new")
        self.advance()
        self.poll([opinion])
        fresh = self.view(session_id=third["sessionId"])
        (row,) = fresh["records"]
        self.assertEqual(
            (row["status"], row["classification"], row["cycleId"], row["alertId"]),
            ("baseline", "disclaimer", third["id"], None),
        )
        self.assertEqual(row["firstSeenAt"], alert["firstSeenAt"])
        self.assertLess(row["firstSeenAt"], row["recordedAt"])
        self.assertEqual(self.view(session_id=purchase["sessionId"])["records"], [])
        with self.store.db.connect() as conn:
            rows = conn.execute(ledger_query("tushare")).mappings().all()
            review = audits.session_disclosures(
                conn,
                {"id": purchase["sessionId"], "symbol": self.symbol, "mode": "tushare"},
                rows,
                self.now.date().isoformat(),
                self.now,
            )
            self.assertIn(alert["alertId"], [r["alertId"] for r in review])
            self.assertTrue(
                all(
                    next(iter(r["riskEvidence"].values()))["sessionId"] == purchase["sessionId"]
                    for r in review
                )
            )
            (cover,) = audits.session_disclosure_coverage(
                conn,
                {"id": purchase["sessionId"], "symbol": self.symbol, "mode": "tushare"},
                rows,
                self.now.date().isoformat(),
                self.now,
            )
            self.assertEqual(cover["coverage"]["state"], "unconfigured")
            self.assertLess(cover["coverage"]["linkedAt"], cover["closedAt"])
            self.assertIn("disclosure_coverage", [r["source"] for r in review])
            self.assertEqual(conn.scalar(select(func.count()).select_from(fills)), 6)

    def test_restart_keeps_pending_previous_hour_and_caches_new_cycle(self):
        self.start("sqlite:///" + (self.folder / "resume.db").as_posix())
        self.fill("one")
        self.now = self.now.replace(minute=59, second=30)
        self.poll(rows=[], state="queued", requestId="previous-hour")
        self.advance()
        calls = []

        def complete(method, symbol, start, end, rid):
            calls.append((method, rid))
            return {
                "state": "complete",
                "requestId": rid,
                "from": start,
                "to": end,
                "source": "tushare-pro",
                "dataset": "fina_audit",
                "availableAt": risk._stamp(self.now),
                "symbol": symbol,
                "dataVersion": risk._hash([self.raw]),
                "rows": [self.raw],
                "nextCursor": None,
            }

        restarted = Store(self.url)
        self.addCleanup(restarted.db.dispose)
        self.assertEqual(
            audits.poll_symbol(restarted, self.symbol, at=self.now, read=complete)["state"],
            "observed",
        )
        self.assertEqual(calls, [("GET", "previous-hour")])
        self.now += timedelta(seconds=1)
        self.poll([self.raw])
        self.fill("added-this-hour", self.two)
        self.now += timedelta(seconds=1)

        def forbidden(*args):
            self.fail("new strategy caused a duplicate request")

        self.assertIsNone(audits.poll_symbol(self.store, self.symbol, at=self.now, read=forbidden))
        v = self.view(self.two)
        self.assertEqual((v["state"], v["records"][0]["status"]), ("observed", "baseline"))

    def test_sale_during_fetch_and_unknown_coverage_are_not_backdated(self):
        self.start("sqlite:///" + (self.folder / "inflight.db").as_posix())
        opening = self.fill("open")
        self.now += timedelta(days=1)
        acquired = self.now
        raw = {**self.raw, "audit_result": "否定意见", "ann_date": self.now.strftime("%Y%m%d")}

        def receipt(method, symbol, start, end, rid):
            self.fill("close", side="sell", session=opening["sessionId"])
            return {
                "state": "complete",
                "requestId": "old",
                "from": start,
                "to": end,
                "availableAt": acquired.isoformat(),
                "symbol": symbol,
                "dataset": "fina_audit",
                "source": "tushare-pro",
                "rows": [raw],
                "dataVersion": risk._hash([raw]),
                "nextCursor": None,
            }

        self.assertEqual(
            audits.poll_symbol(self.store, self.symbol, at=self.now, read=receipt)["state"],
            "observed",
        )
        self.assertEqual(self.view()["records"], [])
        self.now += timedelta(hours=1)
        fresh = self.fill("open-later")
        self.now += timedelta(minutes=1)
        self.poll([raw, self.raw])
        records = self.view(session_id=fresh["sessionId"])["records"]
        serious = next(v for v in records if v["classification"])
        self.assertEqual(
            (serious["firstSeenAt"], serious["status"], serious["announcementRelation"]),
            (risk._stamp(acquired), "baseline", "same_day"),
        )
        with self.store.db.connect() as conn:
            ledger = conn.execute(ledger_query("tushare")).mappings().all()
            session = {"id": opening["sessionId"], "mode": "tushare", "symbol": self.symbol}
            (old,) = audits.session_disclosure_coverage(
                conn, session, ledger, self.now.date().isoformat(), self.now
            )
            self.assertEqual(
                (old["coverage"]["state"], old["coverage"]["checkedAt"]), ("unverified", None)
            )
            self.assertEqual(
                audits.session_disclosures(
                    conn, session, ledger, self.now.date().isoformat(), self.now
                ),
                [],
            )
