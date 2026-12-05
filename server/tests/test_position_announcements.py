"""Announcement source receipts and title-only review flags for actual holding cycles."""

import os
import unittest
from datetime import timedelta

from sqlalchemy import func, select

from server import (
    position_announcements as anns,
    position_disclosures as audits,
    position_risk as risk,
)
from server.portfolio import ledger_query
from server.tests import test_position_disclosures as fixtures


class AnnouncementTests(unittest.TestCase):
    symbol = fixtures.DisclosureTests.symbol
    one = fixtures.DisclosureTests.one
    two = fixtures.DisclosureTests.two
    start = fixtures.DisclosureTests.start
    fill = fixtures.DisclosureTests.fill
    advance = fixtures.DisclosureTests.advance

    def setUp(self):
        fixtures.DisclosureTests.setUp(self)
        self.start("sqlite:///" + (self.folder / "notices.db").as_posix())
        self.raw = {
            "ts_code": self.symbol,
            "ann_date": self.now.strftime("%Y%m%d"),
            "name": "工商银行",
            "title": "工商银行：关于收到中国证券监督管理委员会《立案告知书》的公告",
            "url": "https://example.test/notice/601398.pdf",
            "rec_time": None,
        }

    def receipt(self, rows, changes=None):
        def read(method, symbol, start, end, rid):
            self.assertEqual(symbol, self.symbol)
            by_url = {r["url"]: r for r in rows}
            ordered = sorted(by_url.values(), key=lambda r: (r["ann_date"], r["url"]))
            return {
                "state": "complete",
                "symbol": symbol,
                "from": start,
                "to": end,
                "dataset": "anns_d",
                "source": "tushare-pro",
                "requestId": rid or self.now.strftime("anns-%Y%m%dT%H"),
                "availableAt": risk._stamp(self.now),
                "rows": rows,
                "nextCursor": None,
                "dataVersion": risk._hash(ordered),
                **(changes or {}),
            }

        return read

    def poll(self, rows, **changes):
        return anns.poll_symbol(
            self.store, self.symbol, at=self.now, read=self.receipt(rows, changes)
        )

    def view(self, strategy=None, **kwargs):
        with self.store.db.connect() as conn:
            return anns.read_announcements(
                conn, "tushare", self.symbol, strategy or self.one, **kwargs
            )

    def test_headline_scope(self):
        groups = {
            "risk_warning": [
                "关于公司股票被实施退市风险警示暨停牌的公告",
                "工商银行关于公司股票交易被实施其他风险警示的公告",
            ],
            "delisting": [
                "关于公司股票终止上市的公告",
                "关于股票将进入退市整理期交易的公告",
                "关于收到上海证券交易所关于终止公司股票上市的决定的公告",
            ],
            "investigation": [
                self.raw["title"],
                "关于公司因涉嫌信息披露违法违规被中国证监会立案调查的公告",
            ],
            "risk_warning_removed": ["关于公司股票撤销退市风险警示的公告"],
            "possible": [
                "关于公司股票可能被终止上市的公告",
                "关于公司股票终止上市风险提示公告",
                "关于申请撤销风险警示的公告",
            ],
            "progress": [
                "公司被中国证监会立案调查事项进展公告",
                "关于收到终止上市事先告知书的公告",
                "关于终止上市决定被撤销的公告",
                "关于撤销退市风险警示并实施其他风险警示的公告",
            ],
            "negated": [
                "关于公司未被立案调查的澄清公告",
                "关于不存在实施退市风险警示情形的说明",
                "关于未能撤销退市风险警示的公告",
            ],
            "other": [
                "收到控股股东被中国证监会立案调查的告知函",
                "关于公司董事长被立案调查的公告",
                "关于担保方收到中国证监会立案告知书的公告",
                "关于公司收到法院立案通知书的公告",
                "关于公司收到中国证监会对担保方的立案告知书的公告",
                "关于收到中国证监会立案告知书（当事人为张某）的公告",
                "关于公司因李某被中国证监会立案调查的公告",
                "关于收到子公司股票终止上市决定的公告",
                "公司收到关于债券终止上市的决定",
                "关于公司被行政处罚的公告",
                "年度报告",
            ],
        }
        for expected, titles in groups.items():
            for title in titles:
                with self.subTest(title=title):
                    self.assertEqual(anns.classify(title, self.raw["name"]), expected)

    def test_ledger_sqlite(self):
        self.exercise()

    @unittest.skipUnless(os.getenv("RESEARCH_TEST_PG_BIN"), "requires private PostgreSQL")
    def test_ledger_postgresql(self):
        self.start(self.enterContext(fixtures.private_pg(str(self.folder))))
        self.exercise()

    def exercise(self):
        one = self.fill("open-one")
        two = self.fill("open-two", self.two)
        self.assertEqual(self.poll([])["state"], "empty")
        self.assertEqual(self.view()["coverage"]["from"], "2025-04-06")
        before = self.now
        self.advance()
        preopen = {**self.raw, "url": self.raw["url"] + "?previous", "ann_date": "20250505"}
        self.assertEqual(self.poll([self.raw, preopen, self.raw])["count"], 2)
        for strategy, trade in ((self.one, one), (self.two, two)):
            records = self.view(strategy, session_id=trade["sessionId"])["records"]
            self.assertEqual(len(records), 2)
            event = next(v for v in records if v["url"] == self.raw["url"])
            base = next(v for v in records if v["url"] == preopen["url"])
            self.assertEqual(base["status"], "baseline")
            self.assertEqual((event["status"], event["classification"]), ("alert", "investigation"))
            self.assertEqual(event["raw"], self.raw)
            self.assertEqual(event["sourceRef"], self.raw["url"])
            self.assertEqual(event["cycleId"], trade["id"])
            self.assertEqual(event["sessionId"], trade["sessionId"])
        self.assertEqual(self.view(known_at=before)["records"], [])
        with self.store.db.connect() as conn:
            self.assertEqual(
                audits.read_disclosures(conn, "tushare", self.symbol, self.one)["state"], "waiting"
            )
            self.assertEqual(
                conn.scalar(select(func.count()).select_from(anns.ANNOUNCEMENTS.tables.polls)), 2
            )
            risks = anns.announcement_overview(
                conn,
                "tushare",
                self.now.date(),
                self.now,
                [{"symbol": self.symbol, "strategy": self.one, "quantity": 100}],
            )
            self.assertEqual({r["kind"] for r in risks}, {"announcement_investigation"})
            self.assertEqual([r["announcement"]["url"] for r in risks], [self.raw["url"]])
        self.assertIsNotNone(self.view(limit=1)["nextOffset"])
        self.advance()
        self.poll([preopen, self.raw])
        self.assertEqual(len(self.view()["records"]), 2)
        self.advance()
        self.poll([preopen])
        missed = self.view()["records"][0]
        self.assertEqual(missed["status"], "missing")
        self.assertIsNotNone(missed["relatedAlertId"])
        self.advance()
        self.poll([preopen, self.raw])
        self.assertEqual(self.view()["records"][0]["status"], "restored")
        self.advance()
        corrected = {**self.raw, "title": "公司董事长收到中国证监会立案告知书的公告"}
        self.poll([preopen, corrected])
        rev = self.view()["records"][0]
        self.assertEqual((rev["status"], rev["classification"]), ("withdrawn", "other"))
        self.assertEqual(rev["relatedAlertId"], missed["relatedAlertId"])
        stock = [{"symbol": self.symbol, "strategy": self.one, "quantity": 100}]
        with self.store.db.connect() as conn:
            self.assertEqual(
                anns.announcement_overview(conn, "tushare", self.now.date(), self.now, stock), []
            )
        self.advance()
        self.poll([preopen, self.raw])
        rollback = self.view()["records"][0]
        self.assertEqual(
            (rollback["status"], rollback["alertId"], rollback["relatedAlertId"]),
            ("revised", None, missed["relatedAlertId"]),
        )
        private = self.view(session_id=two["sessionId"])
        self.assertEqual((private["records"], private["quantity"]), ([], 0))
        self.advance(24)
        self.assertEqual(self.view()["state"], "stale")
        self.fill("close-one", side="sell", session=one["sessionId"])
        self.advance()
        reopened = self.fill("reopen")
        self.assertEqual(self.view(session_id=reopened["sessionId"])["records"], [])
        self.advance()
        self.poll([preopen, self.raw])
        self.assertTrue(
            all(
                v["status"] == "baseline"
                for v in self.view(session_id=reopened["sessionId"])["records"]
            )
        )
        session = {"id": one["sessionId"], "symbol": self.symbol, "mode": "tushare"}
        with self.store.db.connect() as conn:
            self.assertEqual(
                anns.announcement_overview(conn, "tushare", self.now.date(), self.now, stock), []
            )
            fills = conn.execute(ledger_query("tushare")).mappings().all()
            (covered,) = anns.session_announcement_coverage(
                conn, session, fills, self.now.date().isoformat(), self.now
            )
            self.assertEqual(covered["coverage"]["state"], "stale")
            review = anns.session_announcements(
                conn, session, fills, self.now.date().isoformat(), self.now
            )
            self.assertTrue(review)
            self.assertEqual(
                {r["riskEvidence"]["announcement"]["cycleId"] for r in review}, {one["id"]}
            )

    def test_receipts_and_unknown_states(self):
        self.fill("one")
        for changes, expected in (
            ({"state": "unavailable", "reason": "no_authorized_account"}, "unauthorized"),
            ({"state": "unavailable", "reason": "feed_disabled"}, "unconfigured"),
            ({"state": "running"}, "waiting"),
            ({"dataVersion": "a" * 64}, "failed"),
            ({"dataset": "fina_audit"}, "failed"),
            ({"symbol": "600000.SH"}, "failed"),
            ({"nextCursor": "more"}, "failed"),
            ({"availableAt": risk._stamp(self.now + timedelta(days=10))}, "failed"),
            ({"from": "2010-01-01"}, "failed"),
        ):
            with self.subTest(changes=changes):
                self.assertEqual(self.poll([self.raw], **changes)["state"], expected)
                self.advance()
        bad_rows = [
            [{**self.raw, "ann_date": "20250508"}],
            [{**self.raw, "url": "javascript:alert(1)"}],
            [{**self.raw, "title": ""}],
            [{**self.raw, "rec_time": "2026-01-01 09:00:00"}],
            [self.raw, {**self.raw, "title": "另一标题"}],
        ]
        for rows in bad_rows:
            self.assertEqual(self.poll(rows)["state"], "failed")
            self.advance()
        self.assertEqual(self.view()["records"], [])
        self.assertEqual(self.poll([])["state"], "empty")
