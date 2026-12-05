"""Operator receipts and session-scoped MCP share a single manual distribution ledger."""

import os
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlencode

from server.api import app
from server.tests import test_console, test_session_mcp


class DistributionApiTest(unittest.TestCase):
    def test_only_confirmed_broker_credits_enter_both_views(self):
        self.enterContext(
            patch.dict(
                os.environ,
                RESEARCH_EMBEDDED_WORKER="0",
                RESEARCH_ROTATION_WATCH_ENABLED="0",
                MARKET_DATA_URL="http://127.0.0.1:1",
                TUSHARE_TOKEN="",
            )
        )
        console = test_console.ConsoleTest()
        self.addCleanup(console.doCleanups)
        console.setUp()
        console.url = console.url.removesuffix("/tasks")
        day, stock = "2026-12-02", "601398.SH"
        scope = {"mode": "offline", "symbol": stock}
        sessions = []
        for strategy, qty in [("A", 200), ("B", 100)]:
            task = console.request(
                "/tasks", {**scope, "date": day, "question": "分配回执演练" + strategy}
            )
            sid = task["sessionId"]
            sessions.append(sid)
            console.request("/tasks/" + task["id"] + "/cancel", {})
            console.request(
                "/portfolio/trades",
                {
                    **scope,
                    "strategy": strategy,
                    "sessionId": sid,
                    "date": "2026-11-30",
                    "time": "10:05",
                    "side": "buy",
                    "quantity": qty,
                    "price": "9.17",
                    "fees": "1",
                },
                {"Idempotency-Key": "d-buy-" + strategy},
            )

        root = "/portfolio/distributions"
        body = {
            "recordDate": "2026-12-01",
            "creditDate": day,
            "cashAmount": "1.00",
            "bonusShares": 2,
            "reference": "演练交割单一",
        }
        preview = console.request(root + "/preview", {**scope, **body})
        self.assertEqual(
            [
                (r["recordShares"], r["cashAmount"], r["bonusShares"])
                for r in preview["allocations"]
            ],
            [(200, "0.67", 1), (100, "0.33", 1)],
        )
        listing = root + "?" + urlencode({**scope, "asOf": day})
        self.assertEqual(console.request(listing)["total"], 0)
        with self.assertRaises(HTTPError) as changed:
            console.request(
                root,
                {**scope, **body, "expectedAllocations": [preview["allocations"][0]]},
                {"Idempotency-Key": "d-first"},
            )
        self.assertEqual(changed.exception.code, 409)
        entry = {**scope, **body, "expectedAllocations": preview["allocations"]}
        posted = console.request(root, entry, {"Idempotency-Key": "d-first"})
        self.assertEqual(console.request(root, entry, {"Idempotency-Key": "d-first"}), posted)

        sid = sessions[0]
        run_path = "/sessions/" + sid + "/runs"
        run = console.request(run_path, {"date": day, "question": "核对到账和当前研究视野"})
        store = app.state.store
        job = store.claim()
        self.assertEqual(job["id"], run["id"])
        second = {**body, "cashAmount": "2.01", "bonusShares": 0, "reference": "演练交割单二"}

        def mcp(*calls):
            return test_session_mcp.SessionMcpTest().stdio(
                sid,
                job["id"],
                day,
                console.url.removesuffix("/api/research"),
                list(calls),
                job["lease"],
            )

        query, assets, positions, projection, draft, repeated, other_scope, future = mcp(
            ("query_distributions", {}),
            ("query_account_assets", {}),
            ("query_positions", {}),
            ("preview_distribution", second),
            ("record_distribution", second),
            ("record_distribution", second),
            ("record_distribution", {**second, "symbol": "000001.SZ"}),
            ("preview_distribution", {**second, "creditDate": "2026-12-03"}),
        )
        self.assertEqual([r["id"] for r in query["structuredContent"]["items"]], [posted["id"]])
        self.assertEqual(assets["structuredContent"]["items"][0]["dividendCash"], 1)
        self.assertEqual(
            {
                p["strategy"]: p["dividendCash"]
                for p in positions["structuredContent"]["items"]
                if p["scope"] == "account-strategy"
            },
            {"A": 0.67, "B": 0.33},
        )
        self.assertEqual(projection["structuredContent"]["preview"]["cashAmount"], "2.01")
        self.assertNotIn("sessionId", projection["structuredContent"]["preview"]["allocations"][0])
        self.assertTrue(other_scope["isError"] and future["isError"])
        pending = draft["structuredContent"]
        self.assertEqual(pending, repeated["structuredContent"])
        self.assertEqual(pending["status"], "pending")
        self.assertEqual(console.request(listing)["total"], 1)
        confirm = "/sessions/" + sid + "/proposals/" + pending["id"] + "/confirm"
        with self.assertRaises(HTTPError) as denied:
            console.request(confirm, {}, {"X-Research-Decision": "model"})
        self.assertEqual(denied.exception.code, 403)
        decision = console.request(confirm, {}, {"X-Research-Decision": "user"})
        self.assertEqual(decision["status"], "confirmed")
        self.assertEqual(console.request(confirm, {}, {"X-Research-Decision": "user"}), decision)
        latest = console.request(listing + "&limit=1")
        self.assertEqual((latest["total"], latest["nextOffset"]), (2, 1))
        again = mcp(("query_distributions", {}))[0]["structuredContent"]
        self.assertEqual(again, query["structuredContent"])
        earlier = console.request(listing + "&" + urlencode({"knownAt": run["createdAt"]}))
        self.assertEqual([r["id"] for r in earlier["items"]], [posted["id"]])

        # A later fill can change the record-date basis after the proposal was prepared.
        third = {**second, "recordDate": day, "reference": "待复核的第三笔"}
        pending_third = mcp(("record_distribution", third))[0]["structuredContent"]
        console.request(
            "/portfolio/trades",
            {
                **scope,
                "strategy": "A",
                "sessionId": sid,
                "date": day,
                "time": "14:00",
                "side": "buy",
                "quantity": 100,
                "price": "9.10",
                "fees": "1",
            },
            {"Idempotency-Key": "d-extra"},
        )
        with self.assertRaises(HTTPError) as stale_basis:
            console.request(
                "/sessions/" + sid + "/proposals/" + pending_third["id"] + "/confirm",
                {},
                {"X-Research-Decision": "user"},
            )
        self.assertEqual(stale_basis.exception.code, 409)
        self.assertEqual(console.request(listing)["total"], 2)
