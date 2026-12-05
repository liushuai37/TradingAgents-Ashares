import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import func, select, update

from server.portfolio import Fill, fills, record_fill
from server.position_monitor import evaluate, shared_quote
from server.portfolio_sessions import (
    monitor_at, read_monitors, session_has_open_position, session_trades, set_monitor, trade_links,
)
from server.store import Store, research_sessions


class TradeSessionTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store("sqlite:///" + (Path(directory.name) / "trades.sqlite").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.fill = {"symbol": "601398.SH", "mode": "offline", "strategy": "甲", "date": "2026-11-16",
                     "time": "10:01", "side": "buy", "quantity": 100, "fees": 1, "price": 5}
        self.as_of = date(2026, 11, 20)

    def add(self, key, **changes):
        return record_fill(self.store, key, Fill.model_validate({**self.fill, **changes}))

    def test_trade_import_inventory_monitor_and_reopen(self):
        with ThreadPoolExecutor(3) as pool:
            copies = list(pool.map(lambda _: self.add("first"), range(5)))
        first = copies[0]
        self.assertTrue(all(t == first for t in copies))
        sid = first["sessionId"]
        session = self.store.session(sid)
        self.assertEqual((session["source"], session["runCount"]), ("TRADE_IMPORT", 0))
        self.assertTrue(first["recordedAt"].endswith("Z"))
        self.assertEqual(first["actualAt"], "2026-11-16T10:01:00+08:00")
        self.assertEqual(self.add("add", quantity=20)["sessionId"], sid)
        separate = self.add("other", strategy="乙", quantity=50)
        self.assertNotEqual(separate["sessionId"], sid)
        with self.assertRaises(HTTPException):
            self.add("wrong", sessionId=separate["sessionId"])
        time_before_entry = datetime(2026, 11, 20, 10, tzinfo=timezone.utc)
        unseen = session_trades(self.store, sid, self.as_of, time_before_entry)
        self.assertEqual((unseen["trades"], unseen["stockQuantity"]), ([], 0))
        monitor = read_monitors(self.store, "offline")["monitors"][0]
        self.assertTrue(monitor["required"] and monitor["enabled"])
        self.assertEqual(monitor["quantity"], 170)
        past = monitor_at(self.store, "offline", self.fill["symbol"], self.as_of, time_before_entry)
        self.assertIsNone(past["enabled"])
        self.assertFalse(past["required"])
        with self.assertRaises(HTTPException):
            set_monitor(self.store, "offline", self.fill["symbol"], False)
        self.assertEqual(self.add("sell", date="2026-11-17", side="sell", quantity=120)["sessionId"], sid)
        archive = session_trades(self.store, sid, self.as_of)
        self.assertEqual((archive["stockQuantity"], archive["sessionQuantity"], len(archive["messages"])), (50, 0, 3))
        with self.store.db.connect() as conn:
            self.assertFalse(session_has_open_position(conn, sid))
            self.assertTrue(session_has_open_position(conn, separate["sessionId"]))
        self.add("flat", date="2026-11-18", side="sell", quantity=50, strategy="乙")
        self.assertFalse(set_monitor(self.store, "offline", self.fill["symbol"], False)["enabled"])
        fresh = self.add("reopen", date="2026-11-19")
        self.assertNotIn(fresh["sessionId"], (sid, separate["sessionId"]))
        self.assertTrue(read_monitors(self.store, "offline")["monitors"][0]["enabled"])
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(fills)),
                             conn.scalar(select(func.count()).select_from(trade_links)))

    def test_ambiguity_explicit_session_and_atomic_rejection(self):
        data = {"mode": "offline", "symbol": self.fill["symbol"], "question": "研究", "date": "2026-11-12"}
        choices = []
        for _ in range(2):
            job = self.store.enqueue(data, {})
            self.store.cancel(job["id"])
            choices.append(job["sessionId"])
        with self.assertRaises(HTTPException) as ambiguous:
            self.add("trade")
        self.assertEqual(ambiguous.exception.status_code, 409)
        with self.assertRaises(HTTPException):
            self.add("trade", sessionId="unknown")
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(fills)), 0)
            self.assertEqual(conn.scalar(select(func.count()).select_from(research_sessions)), 2)
        self.assertEqual(read_monitors(self.store, "offline")["monitors"], [])
        self.assertEqual(self.add("trade", sessionId=choices[1])["sessionId"], choices[1])
        with self.assertRaises(HTTPException):
            self.add("trade", sessionId=choices[0])

    def test_two_same_strategy_cycles_cannot_spend_or_reopen_an_archived_session(self):
        first = self.add("first")["sessionId"]
        with self.assertRaises(HTTPException):
            self.store.archive_session(first)
        self.add("close-one", side="sell", date="2026-11-17")
        self.store.archive_session(first)
        second = self.add("second", date="2026-11-18")["sessionId"]
        self.assertNotEqual(first, second)
        for request in [{"side": "sell", "sessionId": first, "date": "2026-11-19"},
                        {"side": "buy", "sessionId": first, "date": "2026-11-16"},
                        {"side": "buy", "date": "2026-11-16", "quantity": 1}]:
            with self.subTest(request=request), self.assertRaises(HTTPException) as blocked:
                self.add("refused", **request)
            self.assertEqual(blocked.exception.status_code, 409)
        self.assertEqual(self.add("sell-two", side="sell", date="2026-11-19", quantity=40)["sessionId"], second)
        self.assertEqual(session_trades(self.store, first, self.as_of)["sessionQuantity"], 0)
        self.assertEqual(session_trades(self.store, second, self.as_of)["sessionQuantity"], 60)

    def test_unknown_entry_time_is_not_admitted_to_historical_inventory(self):
        trade = self.add("legacy")
        sid = trade["sessionId"]
        with self.store._write() as conn:
            conn.execute(update(trade_links).where(trade_links.c.trade == trade["id"]).values(recorded_at=None))
        known = datetime.now(timezone.utc)
        view = session_trades(self.store, sid, self.as_of, known)
        self.assertEqual((view["stockQuantity"], view["sessionQuantity"], view["unknownRecordedAtCount"], view["trades"]),
                         (None, None, 1, []))
        monitor = monitor_at(self.store, "offline", self.fill["symbol"], self.as_of, known)
        self.assertIsNone(monitor["quantity"])
        self.assertIsNone(monitor["required"])
        self.assertEqual(session_trades(self.store, sid, self.as_of)["sessionQuantity"], 100)

    def test_check_persists_the_observed_mark_and_failure_and_respects_time(self):
        self.add("first")
        symbol = self.fill["symbol"]
        now = datetime.now(timezone.utc)
        before = monitor_at(self.store, "offline", symbol, now.date(), now)
        self.assertEqual(before["executionStatus"], "unverified")
        with patch("server.position_monitor.marks", return_value={symbol: {
            "price": 6, "date": self.fill["date"], "evidence": "e1", "taskId": "test", "source": "offline fixture",
        }}):
            sample = evaluate(self.store, "offline", symbol, now)
        self.assertEqual((sample["result"], sample["quantity"], sample["value"], sample["unrealized"]),
                         ("prior_close", 100, 600, 99))
        current = read_monitors(self.store, "offline")["monitors"][0]
        self.assertEqual(current["lastSample"], sample)
        self.assertIsNone(evaluate(self.store, "offline", symbol, now))
        later = now + timedelta(minutes=1)
        error = evaluate(self.store, "offline", symbol, later)
        self.assertEqual((error["result"], error["value"]), ("failed", None))
        historic = monitor_at(self.store, "offline", symbol, date.fromisoformat(sample["asOf"]), now)
        self.assertEqual(historic["lastSample"], sample)
        late = monitor_at(self.store, "offline", symbol, date.fromisoformat(error["asOf"]), later)
        self.assertEqual(late["lastSample"], error)

    def test_minute_and_close_select_only_the_requested_stock_and_observation(self):
        day = "2026-12-02"
        symbol = self.fill["symbol"]
        base = {"symbol": symbol, "tradeDate": day, "bar": {"close": "5.15"},
                "source": "fixture", "releaseId": 3, "minuteEndAt": day + "T02:01:00Z"}
        calendar = {"rows": [{"exchange": "SSE", "cal_date": "20261202", "is_open": "1"}]}
        with patch("server.position_monitor._read_monitor", side_effect=[calendar, {"dataVersion": "v1", "rows": [
            base, {**base, "minuteEndAt": day + "T02:03:00Z"}, {**base, "symbol": "600000.SH"},
        ]}]):
            quote = shared_quote(symbol, datetime.fromisoformat(day + "T02:02:00+00:00"))
        self.assertEqual((quote["price"], quote["quotedAt"], quote["dataVersion"]),
                         ("5.15", day + "T02:01:00+00:00", "v1"))
        with patch("server.position_monitor._read_monitor", side_effect=[calendar, {"dataVersion": "v2", "source": "test",
                   "rows": [{"ts_code": symbol, "close": "5.25", "trade_date": "20261202"}]}]):
            quote = shared_quote(symbol, datetime.fromisoformat(day + "T09:00:00+00:00"))
        self.assertEqual((quote["kind"], quote["date"], quote["price"]), ("daily", day, "5.25"))

    def test_market_calendar_lunch_and_unpublished_close(self):
        symbol = self.fill["symbol"]
        calendar = {"rows": [{"exchange": "SSE", "cal_date": "20261202", "is_open": 1}]}
        prior = {"dataVersion": "v2", "source": "test", "rows": [
            {"ts_code": symbol, "close": "5.25", "trade_date": "20261201"}]}
        bar = {"symbol": symbol, "tradeDate": "2026-12-02", "bar": {"close": 6}, "releaseId": 3, "source": "test"}
        minute = {"dataVersion": "v3", "rows": [{**bar, "minuteEndAt": "2026-12-02T03:30:00Z"}]}
        for clock, phase, lag in (("12:50", "lunch", 0), ("13:02", "trading", 120)):
            with patch("server.position_monitor._read_monitor", side_effect=[calendar, minute]):
                q = shared_quote(symbol, datetime.fromisoformat("2026-12-02T" + clock + ":00+08:00"))
            self.assertEqual((q["marketPhase"], q["tradingLagSeconds"]), (phase, lag))
        minute["rows"][0]["minuteEndAt"] = "2026-12-02T07:00:00Z"
        with patch("server.position_monitor._read_monitor", side_effect=[calendar, prior, minute]):
            q = shared_quote(symbol, datetime.fromisoformat("2026-12-02T16:12:00+08:00"))
        self.assertEqual((q["kind"], q["marketPhase"], q["tradingLagSeconds"]), ("minute", "awaiting_daily_close", 0))
        calendar["rows"][0]["is_open"] = 0
        with patch("server.position_monitor._read_monitor", side_effect=[calendar, prior]) as api:
            q = shared_quote(symbol, datetime.fromisoformat("2026-12-02T10:10:00+08:00"))
        self.assertEqual((q["kind"], q["marketPhase"], q["date"]), ("daily", "closed", "2026-12-01"))
        self.assertEqual(api.call_args_list[1].args[-1]["to"], "2026-12-01")
