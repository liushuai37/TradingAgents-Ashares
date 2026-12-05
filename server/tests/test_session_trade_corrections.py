"""A Run can propose a correction to a visible session fill. Only the operator can book it."""
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlencode

from server.api import app
from server.tests import test_console, test_session_mcp
from server.tests.test_research_search import private_pg


class SessionTradeCorrectionsTest(unittest.TestCase):
    def test_icbc_sleeves_cash_archives_and_scoped_stdio_proposals(self):
        self.exercise()

    @unittest.skipUnless(os.getenv("RESEARCH_TEST_PG_BIN"), "requires private PostgreSQL")
    def test_postgres_concurrent_confirmations_and_frozen_reads(self):
        temporary = self.enterContext(tempfile.TemporaryDirectory())
        url = self.enterContext(private_pg(temporary))
        self.exercise(url.render_as_string(hide_password=False))

    def exercise(self, database=None):
        self.enterContext(patch.dict(os.environ, RESEARCH_EMBEDDED_WORKER="0", RESEARCH_ROTATION_WATCH_ENABLED="0",
                                     MARKET_DATA_URL="http://127.0.0.1:1", TUSHARE_TOKEN=""))
        console = test_console.ConsoleTest()
        self.addCleanup(console.doCleanups)
        if database:
            self.enterContext(patch.dict(os.environ, RESEARCH_DATABASE_URL=database))
            console.launch()
        else:
            console.setUp()
        console.url = console.url.removesuffix("/tasks")
        store = app.state.store
        symbol = "601398.SH"
        day = "2026-12-02"
        book = "/portfolio"
        portfolio = book + "?mode=offline&asOf=" + day

        def post(path, data, key):
            return console.request(path, data, {"Idempotency-Key": key})

        def ledger_trade(session, strategy, key, date, side, quantity, price):
            return post(book + "/trades", {"mode": "offline", "symbol": symbol, "sessionId": session,
                        "strategy": strategy, "date": date, "time": "15:00", "side": side, "quantity": quantity,
                        "price": price, "fees": "1", "judgment": "工行交割单核对演练"}, key)

        # Independent research and inventory for the same stock within a shared cash account.
        first, other = [console.request("/tasks", {"mode": "offline", "symbol": symbol, "date": day,
                                       "question": q}) for q in ("工行策略甲", "工行策略乙")]
        for task in (first, other):
            console.request(f"/tasks/{task['id']}/cancel", {})
        sid = first["sessionId"]
        post(book + "/cash-flows", {"mode": "offline", "date": "2026-12-01", "kind": "opening",
                                   "amount": "10000", "note": "测试账本期初"}, "open")
        buy = ledger_trade(sid, "甲", "a-buy", "2026-12-01", "buy", 200, "9.17")
        foreign = ledger_trade(other["sessionId"], "乙", "b-buy", "2026-12-01", "buy", 100, "9.07")
        sell = ledger_trade(sid, "甲", "a-sell", day, "sell", 100, "9.10")
        before = console.request(portfolio)
        self.assertEqual(before["account"]["cash"], 8166)
        run = console.request(f"/sessions/{sid}/runs", {"date": day, "question": "按交割单复核买价"})
        anchor = store.claim()
        self.assertEqual(run["id"], anchor["id"])

        def mcp(*calls, run=anchor):
            return test_session_mcp.SessionMcpTest().stdio(
                sid, run["id"], day, console.url.removesuffix("/api/research"), calls, run["lease"])

        receipt_path = book + f"/trades/{buy['id']}/corrections"
        replacement = {"date": "2026-12-01", "time": "15:00", "side": "buy", "quantity": 200,
                       "price": "9.07", "fees": "1"}
        draft = {"tradeId": buy["id"], "expectedRevision": 1, "reason": "按交割单更正买价",
                 "replacement": replacement}
        read = ("query_trades", {})
        wrong_day = {**replacement, "date": "2026-12-03"}
        frozen, pending, repeated, void, wrong_owner, future = mcp(
            read, ("correct_trade", draft), ("correct_trade", draft), ("correct_trade", {**draft, "replacement": None}),
            ("correct_trade", {**draft, "tradeId": foreign["id"]}),
            ("correct_trade", {**draft, "replacement": wrong_day}))
        self.assertEqual({(t["id"], t["revision"]) for t in frozen["structuredContent"]["items"]},
                         {(buy["id"], 1), (sell["id"], 1)})
        saved = pending["structuredContent"]
        self.assertEqual(saved["status"], "pending")
        self.assertEqual(saved["id"], repeated["structuredContent"]["id"])
        self.assertTrue(wrong_owner["isError"] and future["isError"])
        self.assertEqual(console.request(receipt_path)["corrections"], [])
        self.assertEqual(console.request(portfolio)["account"]["cash"], 8166)
        proposal_path = f"/sessions/{sid}/proposals/"

        def confirm(proposal_id):
            return console.request(proposal_path + proposal_id + "/confirm", {}, {"X-Research-Decision": "user"})

        with self.assertRaises(HTTPError) as denied:
            console.request(proposal_path + saved["id"] + "/confirm", {}, {"X-Research-Decision": "model"})
        self.assertEqual(denied.exception.code, 403)
        with ThreadPoolExecutor(max_workers=2) as pool:
            decisions = list(pool.map(confirm, [saved["id"]] * 2))
        self.assertEqual(decisions[0], decisions[1])
        self.assertEqual(decisions[0]["resultId"], buy["id"])
        with self.assertRaises(HTTPError) as stale:
            confirm(void["structuredContent"]["id"])
        self.assertEqual(stale.exception.code, 409)
        current = console.request(portfolio)
        self.assertEqual(current["account"]["cash"], 8186)
        sleeves = {s["strategy"]: (s["quantity"], s["cost"], s["realized"]) for s in current["strategyPositions"]}
        self.assertEqual(sleeves, {"甲": (100, 907.5, 1.5), "乙": (100, 908, 0)})
        self.assertEqual(console.request(book + "/snapshots/" + before["snapshotId"]), before)
        audit = console.request(receipt_path)
        self.assertEqual((audit["revision"], len(audit["corrections"])), (2, 1))
        self.assertEqual(audit["original"]["price"], 9.17)
        self.assertEqual(audit["corrections"][0]["replacement"]["judgment"], "工行交割单核对演练")
        then = urlencode({"knownAt": run["createdAt"]})
        self.assertEqual(console.request(receipt_path + "?" + then)["revision"], 1)
        self.assertEqual(console.request(portfolio + "&" + then)["account"]["cash"], 8166)
        reread, identical, changed = mcp(read, ("correct_trade", draft),
                                        ("correct_trade", {**draft, "reason": "新的提案"}))
        self.assertEqual(reread["structuredContent"], frozen["structuredContent"])
        self.assertEqual(identical["structuredContent"]["id"], saved["id"])
        self.assertTrue(changed["isError"])
        # A subsequent operator voids the sale; the new Run sees three different states
        # (unchanged other sleeve, amended buy, voided sale) through its own audit scope.
        sale_path = book + f"/trades/{sell['id']}/corrections"
        voided = post(sale_path, {"expectedRevision": 1, "reason": "交割单没有这笔卖出", "replacement": None},
                      "void-sale")
        self.assertEqual(voided["revision"], 2)
        self.assertEqual(console.request(portfolio)["account"]["cash"], 7277)
        store.finish(anchor["id"], anchor["lease"], error="隔离演练结束")
        next_run = console.request(f"/sessions/{sid}/runs", {"date": day, "question": "查成交修订历史"})
        live = store.claim()
        self.assertEqual(live["id"], next_run["id"])
        listed, earlier_price, new_price, sale_history, private = mcp(
            ("query_trades", {"includeVoided": True}), ("query_trades", {"tradeId": buy["id"], "limit": 1}),
            ("query_trades", {"tradeId": buy["id"], "offset": 1, "limit": 1}),
            ("query_trades", {"tradeId": sell["id"]}), ("query_trades", {"tradeId": foreign["id"]}), run=live)
        entries = listed["structuredContent"]
        self.assertEqual(entries["voidedCount"], 1)
        self.assertEqual({(r["id"], r["status"]) for r in entries["items"]},
                         {(buy["id"], "active"), (sell["id"], "voided")})
        self.assertEqual(earlier_price["structuredContent"]["items"][0]["price"], 9.17)
        self.assertEqual(new_price["structuredContent"]["items"][0]["price"], 9.07)
        self.assertEqual(sale_history["structuredContent"]["items"][-1]["correctionReason"], "交割单没有这笔卖出")
        self.assertTrue(private["isError"])
