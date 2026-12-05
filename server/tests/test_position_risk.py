"""Fixed-price alerts on a private ledger, with deterministic exchange and knowledge times."""

import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select, update

from server import position_monitor as monitor, position_risk as risk
from server.portfolio import Fill, fills, ledger_query, record_fill
from server.portfolio_sessions import trade_links
from server.store import Store
from server.tests.test_research_search import private_pg


class PositionRiskTests(unittest.TestCase):
    symbol = "601398.SH"
    strategy = "工行策略"
    mode = "tushare"
    start = datetime.fromisoformat("2024-06-03T10:00:00+08:00")

    def test_sqlite(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.exercise("sqlite:///" + (Path(folder) / "risk.db").as_posix())

    @unittest.skipUnless(
        os.environ.get("RESEARCH_TEST_PG_BIN"), "set RESEARCH_TEST_PG_BIN for a private cluster"
    )
    def test_postgres(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.exercise(self.enterContext(private_pg(folder)))

    def exercise(self, url):
        store = Store(url)
        self.addCleanup(store.db.dispose)
        other = Store(url)
        self.addCleanup(other.db.dispose)
        self.now = self.start
        self.enterContext(patch("server.position_risk._now", side_effect=lambda: self.now))
        self.enterContext(
            patch("server.portfolio_sessions.utc_stamp", side_effect=lambda: risk._stamp(self.now))
        )

        def purchase(key, side="buy", strategy=self.strategy, qty=100, session=None):
            fill = Fill(
                mode=self.mode,
                symbol=self.symbol,
                strategy=strategy,
                date=self.now.date(),
                time=self.now.strftime("%H:%M:%S"),
                side=side,
                quantity=qty,
                price="8.2",
                fees="0",
                sessionId=session,
            )
            return record_fill(store, key, fill)

        def read(**kw):
            with store.db.connect() as conn:
                return risk.read_risk(conn, self.mode, self.symbol, self.strategy, **kw)

        def put(token, key, low="8.1", high="9.1", database=None):
            body = risk.RiskInput(
                expectedRevision=token, stopLoss=low, takeProfit=high, reason="复核阈值"
            )
            with (database or store)._write() as conn:
                return risk.set_risk(conn, self.mode, self.symbol, self.strategy, body, key)

        def tick(price="8.1", *, delay=2, **inputs):
            self.now += timedelta(minutes=1)
            at = self.now + timedelta(seconds=delay)
            q = {
                "price": price,
                "date": self.now.date().isoformat(),
                "quotedAt": self.now.isoformat(),
                "kind": "minute",
                "tradingLagSeconds": delay,
                "source": "tushare",
                "sourceEndpoint": "rt_min",
                "releaseId": 41,
                "dataVersion": "epoch:41",
                "priceBasis": "unadjusted",
                "currency": "CNY",
                "marketPhase": "trading",
                "availableAt": at.isoformat(),
            }
            q.update(inputs)
            self.now = at
            with patch("server.position_monitor.shared_quote", return_value=q):
                monitor.evaluate(store, self.mode, self.symbol, at=at)
                self.assertIsNone(monitor.evaluate(store, self.mode, self.symbol, at=at))
            return read()

        opening = purchase("buy")
        purchase("other-strategy", strategy="另一策略", qty=50)
        fresh = read()
        self.assertEqual(
            (fresh["cycleId"], fresh["quantity"], fresh["state"]),
            (opening["id"], 100, "unconfigured"),
        )
        self.assertIsNotNone(fresh["revision"])
        original = put(fresh["revision"], "first")
        self.assertEqual(put(fresh["revision"], "first"), original)
        with self.assertRaises(HTTPException):
            put(fresh["revision"], "first", high="9.2")
        with self.assertRaises(HTTPException):
            put(fresh["revision"], "stale")
        self.assertEqual(read()["state"], "waiting_quote")
        # Prices earlier than installation or published later cannot open an alert.
        self.assertEqual(
            tick(quotedAt=(self.start - timedelta(minutes=1)).isoformat())["state"], "waiting_quote"
        )
        # A Shanghai timestamp can sort after the later UTC row even though it arrived out of order.
        late = self.start + timedelta(seconds=30)
        with store._write() as conn:
            rows = conn.execute(ledger_query(self.mode)).mappings().all()
            sample = {"checkedAt": late.isoformat(), "asOf": late.date().isoformat()}
            risk.evaluate_rules(conn, self.mode, self.symbol, sample, rows)
            self.assertEqual(conn.scalar(select(func.count()).select_from(risk.evaluations)), 1)
        self.assertEqual(
            tick(availableAt=(self.start + timedelta(days=1)).isoformat())["state"], "waiting_quote"
        )
        self.assertEqual(tick(priceBasis="hfq")["state"], "waiting_quote")
        self.assertEqual(tick(source="synthetic-market")["state"], "waiting_quote")
        self.assertEqual(tick(tradingLagSeconds=181)["state"], "waiting_quote")
        breach = tick()
        self.assertEqual(breach["state"], "stop_loss")
        first = breach["lastEvaluation"]
        self.assertEqual(
            (first["quote"]["price"], first["quantity"], first["threshold"]), ("8.1", 100, "8.1")
        )
        self.assertTrue(first["alertId"])
        repeated = tick()["lastEvaluation"]
        self.assertEqual(
            (repeated["alertId"], repeated["activeAlertId"], repeated["activeAlertAt"]),
            (None, first["alertId"], first["checkedAt"]),
        )
        changed = put(original["revision"], "edit-a", high="9.2")
        put(changed["revision"], "edit-b", high="9.3")
        waited = tick(dataVersion=None)
        self.assertEqual(waited["state"], "waiting_quote")
        repeated = tick()["lastEvaluation"]
        self.assertIsNone(repeated["alertId"])
        with store.db.connect() as conn:
            overview = risk.risk_overview(
                conn,
                self.mode,
                self.now.date(),
                self.now,
                [{"symbol": self.symbol, "strategy": self.strategy, "quantity": 100}],
            )
        self.assertEqual(
            (overview[0]["kind"], overview[0]["alertId"], overview[0]["at"]),
            ("stop_loss", first["alertId"], first["checkedAt"]),
        )
        self.assertEqual(tick("8.5")["lastEvaluation"]["activeAlertId"], None)
        self.assertNotEqual(tick()["lastEvaluation"]["alertId"], first["alertId"])
        self.assertEqual(tick("9.4")["state"], "take_profit")
        historical = read(as_of=self.start.date(), known_at=self.start + timedelta(seconds=1))
        self.assertEqual(
            (historical["state"], historical["revision"]), ("waiting_quote", original["revision"])
        )
        self.assertEqual(read(session_id="different")["history"], [])
        with store.db.connect() as conn:
            self.assertEqual(
                risk.read_risk(conn, "offline", self.symbol, self.strategy)["quantity"], 0
            )
            self.assertEqual(
                risk.read_risk(conn, self.mode, self.symbol, "另一策略")["history"], []
            )
        expected = read()["revision"]

        def race(index):
            try:
                return put(
                    expected,
                    "race-" + str(index),
                    high=str(10 + index),
                    database=(store, other)[index],
                )
            except HTTPException as exc:
                return exc.status_code

        with ThreadPoolExecutor(2) as pool:
            result = list(pool.map(race, (0, 1)))
        self.assertEqual(sum(isinstance(v, dict) for v in result), 1)
        self.assertIn(409, result)
        active = read()["revision"]
        put(active, "clear", None, None)
        self.assertEqual(tick()["state"], "cleared")
        all_events = read()["history"]
        self.assertEqual(len([x for x in all_events if x["type"] == "alert"]), 3)
        self.assertEqual(read(limit=2, offset=2)["history"], all_events[2:4])
        self.assertEqual(read(limit=2)["nextOffset"], 2)
        self.now = self.start + timedelta(days=1)
        purchase("sell", side="sell", session=opening["sessionId"])
        self.assertEqual(read()["state"], "no_position")
        self.assertTrue(read()["history"])
        reopened = purchase("reopen", qty=30)
        current = read()
        self.assertEqual(
            (current["cycleId"], current["state"], current["quantity"]),
            (reopened["id"], "unconfigured", 30),
        )
        self.assertNotEqual(current["revision"], fresh["revision"])
        with self.assertRaises(HTTPException):
            put(fresh["revision"], "old-cycle")
        with store._write() as conn:
            with self.assertRaises(HTTPException):
                risk.set_risk(
                    conn,
                    self.mode,
                    self.symbol,
                    self.strategy,
                    risk.RiskInput(
                        expectedRevision=current["revision"],
                        stopLoss="7",
                        takeProfit=None,
                        reason="复核",
                    ),
                    "foreign",
                    expected_session_id="different",
                )
            conn.execute(
                update(trade_links)
                .where(trade_links.c.trade == reopened["id"])
                .values(recorded_at=None)
            )
        unknown = read()
        self.assertFalse(unknown["positionVerified"])
        self.assertIsNone(unknown["revision"])
        with self.assertRaises(HTTPException):
            put(current["revision"], "unverified")
        with store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(fills)), 4)

    def test_actual_monitor_requires_the_daily_suspension_projection_only_for_an_active_limit(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        store = Store("sqlite:///" + (Path(folder) / "close.db").as_posix())
        self.addCleanup(store.db.dispose)
        now = self.start
        self.enterContext(patch("server.position_risk._now", side_effect=lambda: now))
        self.enterContext(
            patch("server.portfolio_sessions.utc_stamp", side_effect=lambda: risk._stamp(now))
        )
        record_fill(
            store,
            "buy",
            Fill(
                mode=self.mode,
                symbol=self.symbol,
                strategy=self.strategy,
                date=now.date(),
                time="09:45",
                side="buy",
                quantity=10,
                price="8.5",
                fees="0",
            ),
        )

        def read():
            with store.db.connect() as conn:
                return risk.read_risk(conn, self.mode, self.symbol, self.strategy)

        def save(hi):
            token = read()["revision"]
            with store._write() as conn:
                return risk.set_risk(
                    conn,
                    self.mode,
                    self.symbol,
                    self.strategy,
                    risk.RiskInput(
                        expectedRevision=token, stopLoss="8.1", takeProfit=hi, reason="按收盘验证"
                    ),
                    hi,
                )

        save("9.1")
        now = self.start.replace(hour=15, minute=4)
        close_time = now.replace(minute=0)
        quote = {
            "kind": "daily",
            "date": now.date().isoformat(),
            "quotedAt": close_time.isoformat(),
            "availableAt": (close_time + timedelta(minutes=2)).isoformat(),
            "source": "tushare",
            "dataVersion": "v41",
            "price": "8",
            "priceBasis": "unadjusted",
            "currency": "CNY",
            "marketPhase": "post_close",
        }

        def poll(suspensions):
            with (
                patch("server.position_monitor.shared_quote", return_value=quote),
                patch("server.position_monitor._read_monitor", return_value=suspensions) as fetch,
            ):
                sample = monitor.evaluate(store, self.mode, self.symbol, at=now)
                self.assertEqual(sample["value"], 80)
                return fetch.call_count, read()

        page = {
            "part": "suspend_d",
            "dataVersion": "v41",
            "source": "tushare",
            "availableAt": quote["availableAt"],
            "rows": [],
        }
        calls, result = poll(
            {
                **page,
                "rows": [
                    {
                        "ts_code": self.symbol,
                        "trade_date": now.strftime("%Y%m%d"),
                        "suspend_type": "S",
                        "suspend_timing": "",
                    }
                ],
            }
        )
        self.assertEqual((calls, result["state"]), (1, "waiting_quote"))
        self.assertIn("停牌", result["lastEvaluation"]["reason"])
        now += timedelta(minutes=1)
        self.assertEqual(poll({**page, "dataVersion": "v42"})[1]["state"], "waiting_quote")
        now += timedelta(minutes=1)
        self.assertEqual(poll(page)[1]["state"], "stop_loss")
        save("9.2")
        now += timedelta(minutes=1)
        self.assertEqual(poll(page)[1]["state"], "waiting_quote")
        token = read()["revision"]
        with store._write() as conn:
            risk.set_risk(
                conn,
                self.mode,
                self.symbol,
                self.strategy,
                risk.RiskInput(
                    expectedRevision=token, stopLoss=None, takeProfit=None, reason="清除"
                ),
                "clear",
            )
        now += timedelta(minutes=1)
        calls, result = poll(page)
        self.assertEqual((calls, result["state"]), (0, "cleared"))

    def test_daily_suspensions_and_point_in_time_minute_publication(self):
        when = self.start
        day = when.date().isoformat()
        q = {"date": day, "source": "tushare", "dataVersion": "epoch:72"}
        base = {
            "availableAt": when.isoformat(),
            "part": "suspend_d",
            "source": "tushare",
            "dataVersion": "epoch:72",
            "rows": [],
        }

        def check(page):
            with patch("server.position_monitor._read_monitor", return_value=page) as read:
                result = monitor._suspension_status(self.symbol, q, when)
                self.assertEqual(read.call_args.args[2]["dataVersion"], "epoch:72")
                return result

        self.assertEqual(check(base), "checked")
        suspended = {
            "ts_code": self.symbol,
            "trade_date": day.replace("-", ""),
            "suspend_type": "S",
            "suspend_timing": "",
        }
        self.assertEqual(check({**base, "rows": [suspended]}), "conflict")
        self.assertEqual(
            check({**base, "rows": [suspended, {**suspended, "suspend_type": "R"}]}), "checked"
        )
        self.assertEqual(check({**base, "nextCursor": "p2"}), "unverified")
        self.assertEqual(check({**base, "dataVersion": "later"}), "unverified")
        rows = [
            {
                "symbol": self.symbol,
                "tradeDate": day,
                "minuteEndAt": (when - timedelta(minutes=1)).isoformat(),
                "availableAt": when.isoformat(),
                "bar": {"close": "8.10"},
                "releaseId": 41,
                "source": "tushare",
            }
        ]
        rows.append(
            {
                **rows[0],
                "minuteEndAt": when.isoformat(),
                "availableAt": (when + timedelta(seconds=1)).isoformat(),
                "releaseId": 42,
                "bar": {"close": "9.99"},
            }
        )
        with patch(
            "server.position_monitor._read_monitor",
            return_value={"rows": rows, "dataVersion": "epoch:72"},
        ):
            quote = monitor._minute_quote(self.symbol, when)
            self.assertEqual((quote["price"], quote["dataVersion"]), ("8.10", "epoch:41"))
            self.assertEqual(
                monitor._minute_quote(self.symbol, when + timedelta(seconds=1))["price"], "9.99"
            )

    def test_decimal_and_operator_boundary(self):
        params = {
            "expectedRevision": "0" * 64,
            "reason": "理由",
            "stopLoss": "8.1",
            "takeProfit": "9",
        }
        for replace in (
            {"stopLoss": 8.1},
            {"stopLoss": "1e2"},
            {"takeProfit": "0"},
            {"reason": " "},
            {"stopLoss": "8.12345"},
            {"takeProfit": "8.1"},
        ):
            with self.assertRaises(ValidationError):
                risk.RiskInput(**{**params, **replace})
        with self.assertRaises(HTTPException) as err:
            risk.put_risk(
                SimpleNamespace(headers={"sec-fetch-site": "cross-site"}),
                self.mode,
                self.symbol,
                self.strategy,
                risk.RiskInput(**params),
                "key",
                "user",
            )
        self.assertEqual(err.exception.status_code, 403)
