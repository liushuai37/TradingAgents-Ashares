"""Exercise the actual stdio MCP, session API and strategy ledger in an isolated account."""

import os
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, time, timedelta
from unittest.mock import patch
from urllib.error import HTTPError

from sqlalchemy import func, select, update

from server.api import app
from server.market_collection import SHANGHAI
from server.portfolio import Fill, ledger_query, record_fill
from server.portfolio_sessions import trade_links
from server.position_risk import RiskInput, evaluate_rules, read_risk, rules, set_risk
from server.tests import test_console, test_session_mcp


class SessionRiskTest(unittest.TestCase):
    def test_scoped_rule_drafts_require_single_human_decision_and_the_same_holding_cycle(self):
        self.enterContext(
            patch.dict(
                os.environ, RESEARCH_EMBEDDED_WORKER="0", MARKET_DATA_URL="http://127.0.0.1:1"
            )
        )
        console = test_console.ConsoleTest()
        self.addCleanup(console.doCleanups)
        console.setUp()
        console.url = console.url.removesuffix("/tasks")
        store = app.state.store
        day = datetime.now(SHANGHAI).date()
        sold_day = day - timedelta(days=1)
        while sold_day.weekday() >= 5:
            sold_day -= timedelta(days=1)
        start = sold_day - timedelta(days=1)
        while start.weekday() >= 5:
            start -= timedelta(days=1)
        symbol = "601398.SH"
        data = {
            "symbol": symbol,
            "mode": "offline",
            "date": day.isoformat(),
            "question": "复核工行固定持仓风控",
        }
        first, unrelated = (console.request("/tasks", data) for _ in range(2))
        for task in (first, unrelated):
            console.request(f"/tasks/{task['id']}/cancel", {})
        sid = first["sessionId"]
        other = unrelated["sessionId"]

        def fill(session, strategy, key, side="buy", time="10:00", trade_day=start):
            return record_fill(
                store,
                key,
                Fill(
                    mode="offline",
                    symbol=symbol,
                    strategy=strategy,
                    date=trade_day,
                    time=time,
                    side=side,
                    price="9.10",
                    quantity=100,
                    fees="1",
                    sessionId=session,
                ),
            )

        bought = fill(sid, "突破", "own-buy")
        fill(other, "独立策略", "unrelated-buy")

        def current():
            with store.db.connect() as conn:
                return read_risk(conn, "offline", symbol, "突破")

        # Simulate an earlier rule and a checked closing quote, so the new run can see a real alert edge.
        rule_time = datetime.combine(start, time(14, 55), SHANGHAI).astimezone(UTC)
        closing = rule_time + timedelta(minutes=5)
        with store._write() as conn:
            conn.execute(
                update(trade_links)
                .where(trade_links.c.trade == bought["id"])
                .values(recorded_at=(rule_time - timedelta(minutes=5)).isoformat())
            )
            with patch("server.position_risk._now", return_value=rule_time):
                initial = read_risk(conn, "offline", symbol, "突破")
                seed = RiskInput(
                    stopLoss=None,
                    takeProfit="11.20",
                    expectedRevision=initial["revision"],
                    reason="用户初始录入",
                )
                baseline = set_risk(
                    conn, "offline", symbol, "突破", seed, "seed", expected_session_id=sid
                )
            quote = {
                "kind": "saved-daily",
                "date": start.isoformat(),
                "source": "隔离测试冻结日线",
                "dataVersion": "test-daily-v1",
                "priceBasis": "unadjusted",
                "currency": "CNY",
                "price": "11.25",
                "quotedAt": closing.isoformat(),
                "availableAt": closing.isoformat(),
            }
            sample = {
                "result": "observed",
                "checkedAt": (closing + timedelta(seconds=3)).isoformat(),
                "asOf": start.isoformat(),
                "quote": quote,
            }
            evaluate_rules(
                conn, "offline", symbol, sample, conn.execute(ledger_query("offline")).mappings()
            )

        def follow():
            job = console.request(
                f"/sessions/{sid}/runs", {"date": day.isoformat(), "question": "核对监控价格"}
            )
            anchor = store.claim()
            self.assertEqual(anchor["id"], job["id"])
            return anchor

        run = follow()
        path = "/sessions/" + sid + "/proposals"

        def mcp(*calls, anchor=run, override=None):
            return test_session_mcp.SessionMcpTest().stdio(
                sid,
                anchor["id"],
                day.isoformat(),
                console.url.removesuffix("/api/research"),
                list(calls),
                override or anchor["lease"],
            )

        read = ("query_position_risk", {"strategy": "突破"})
        frozen, foreign = mcp(read, ("query_position_risk", {"strategy": "独立策略"}))
        view = frozen["structuredContent"]
        self.assertEqual(
            (view["quantity"], view["cycleId"], view["revision"]),
            (100, bought["id"], baseline["revision"]),
        )
        alert, rule = view["history"]
        self.assertEqual(
            (alert["type"], alert["state"], alert["threshold"], alert["quote"]["price"]),
            ("alert", "take_profit", "11.2", "11.25"),
        )
        self.assertEqual(
            (rule["id"], view["lastEvaluation"]["alertId"]), (baseline["id"], alert["id"])
        )
        self.assertEqual(
            (foreign["structuredContent"]["cycleId"], foreign["structuredContent"]["history"]),
            (None, []),
        )
        self.assertTrue(mcp(read, override="invalid")[0]["isError"])
        draft = {
            "strategy": "突破",
            "price": "8.50",
            "expectedRevision": baseline["revision"],
            "reason": "用户申请调整监控阈值",
        }
        stop = ("set_stop_loss", draft)
        pending, repeated, profit, bad_scope, bad_leg = mcp(
            stop,
            ("set_stop_loss", {**draft, "price": "8.5000"}),
            ("set_take_profit", {**draft, "price": "12.5"}),
            ("set_stop_loss", {**draft, "strategy": "独立策略"}),
            ("set_stop_loss", {**draft, "price": "11.21"}),
        )
        p = pending["structuredContent"]
        self.assertEqual((p["status"], p["id"]), ("pending", repeated["structuredContent"]["id"]))
        self.assertTrue(bad_scope["isError"] and bad_leg["isError"])
        self.assertEqual(current()["revision"], baseline["revision"])
        items = {i["id"]: i for i in console.request(path + "?status=pending")["proposals"]}
        self.assertEqual(set(items), {p["id"], profit["structuredContent"]["id"]})
        self.assertEqual(
            (items[p["id"]]["payload"]["price"], items[p["id"]]["payload"]["takeProfit"]),
            ("8.5", "11.2"),
        )

        def approve(pid, headers=None):
            return console.request(
                f"{path}/{pid}/confirm", {}, headers or {"X-Research-Decision": "user"}
            )

        with self.assertRaises(HTTPError) as blocked:
            approve(p["id"], {"X-Research-Decision": "user", "Sec-Fetch-Site": "cross-site"})
        self.assertEqual(blocked.exception.code, 403)
        with ThreadPoolExecutor(2) as pool:
            confirmed = list(pool.map(approve, (p["id"], p["id"])))
        self.assertEqual(confirmed[0]["resultId"], confirmed[1]["resultId"])
        revised = current()
        self.assertEqual(
            (revised["rule"]["stopLoss"], revised["rule"]["takeProfit"]), ("8.5", "11.2")
        )
        self.assertEqual(revised["rule"]["id"], confirmed[0]["resultId"])
        with self.assertRaises(HTTPError) as stale:
            approve(profit["structuredContent"]["id"])
        self.assertEqual(stale.exception.code, 409)
        old_view, stale_new = mcp(read, ("set_stop_loss", {**draft, "price": "8.4"}))
        self.assertEqual(old_view["structuredContent"]["revision"], baseline["revision"])
        self.assertTrue(stale_new["isError"])
        store.finish(run["id"], run["lease"], error="retry fixture")
        job = console.request(f"/tasks/{run['id']}/retry", {})
        retry = store.claim()
        self.assertEqual(retry["id"], job["id"])
        self.assertEqual(
            mcp(stop, anchor=retry)[0]["structuredContent"]["resultId"], confirmed[0]["resultId"]
        )
        store.finish(retry["id"], retry["lease"], error="end fixture")
        later = follow()
        (clear,) = mcp(
            ("set_take_profit", {**draft, "price": None, "expectedRevision": revised["revision"]}),
            anchor=later,
        )
        self.assertEqual(clear["structuredContent"]["status"], "pending")
        fill(sid, "突破", "sell-out", "sell", "13:14", sold_day)
        fill(other, "突破", "reopen", "buy", "13:15", sold_day)
        with self.assertRaises(HTTPError) as new_owner:
            approve(clear["structuredContent"]["id"])
        self.assertEqual(new_owner.exception.code, 409)
        self.assertEqual((current()["sessionId"], current()["rule"]), (other, None))
        with store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(rules)), 2)
