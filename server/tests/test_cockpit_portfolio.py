"""Freeze the investment desk at genuine knowledge boundaries, independent of licensed data."""
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import func, insert, select

from server.cockpit_archive import Capture, capture, read_captured
from server.cockpit_portfolio import portfolio_section, unwatch, watch
from server.framework_instances import configure, set_enabled, EnabledInput, InstanceInput
from server.market_collection import SHANGHAI
from server.portfolio import Fill, record_fill, snapshots
from server.portfolio_cash import CashMovement, record_movement
from server.portfolio_sessions import monitor_samples
from server.position_monitor import shared_quote
from server.position_risk import RiskInput, read_risk, set_risk
from server.store import Store


class CockpitPortfolio(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store("sqlite:///" + (Path(tmp.name) / "cockpit.sqlite").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))
        self.day = datetime.now(SHANGHAI).date()
        self.trade_day = self.day - timedelta(days=1)
        while self.trade_day.weekday() >= 5:
            self.trade_day -= timedelta(days=1)
        self.stock = "601398.SH"

    def view(self, mode="offline", at=None):
        return portfolio_section(self.store, mode, self.day, at)

    def test_strategy_risk_alerts_follow_the_cockpit_cutoff_and_stay_in_the_snapshot(self):
        for strategy in ("甲", "乙"):
            record_fill(self.store, "open-" + strategy, Fill(mode="offline", symbol=self.stock,
                        strategy=strategy, date=self.trade_day, time="10:00", side="buy",
                        quantity=100, price="9.10", fees="1.00"))

        def change(strategy, stop, key):
            with self.store._write() as conn:
                current = read_risk(conn, "offline", self.stock, strategy)
                body = RiskInput(expectedRevision=current["revision"], stopLoss=stop,
                                 takeProfit=None, reason="核对策略持仓监控")
                return set_risk(conn, "offline", self.stock, strategy, body, key)

        def strategies(portfolio):
            return [a["strategy"] for a in portfolio["alerts"] if a.get("strategy")]

        before = datetime.now(timezone.utc)
        first = change("甲", "9.00", "enable-A")
        after = datetime.now(timezone.utc)
        with patch("server.cockpit_market.market_view", return_value={"indices": [], "venues": []}):
            frozen = capture(self.store, Capture(mode="offline", asOf=self.day, knownAt=after))
        alerts = [a for a in frozen["portfolio"]["alerts"] if a.get("strategy")]
        self.assertEqual([(a["strategy"], a["kind"], a["revision"]) for a in alerts],
                         [("甲", "waiting_quote", first["revision"])])
        change("乙", "8.80", "enable-B")
        change("甲", None, "clear-A")
        self.assertEqual(strategies(self.view(at=before)), [])
        self.assertEqual(strategies(self.view(at=after)), ["甲"])
        self.assertEqual(strategies(self.view()), ["乙"])
        self.assertEqual(strategies(self.view(mode="tushare")), [])
        self.assertEqual(read_captured(self.store, frozen["id"]), frozen)

    def test_strategy_ownership_comes_from_the_open_cycle_at_the_cutoff(self):
        def session(source):
            with self.store._write() as conn:
                return self.store._create_session(conn, {"mode":"offline", "symbol":self.stock},
                    datetime.now(timezone.utc).isoformat(), source=source)

        def trade(key, sid, strategy, side, day):
            return record_fill(self.store, key, Fill(mode="offline", symbol=self.stock, sessionId=sid,
                strategy=strategy, date=date.fromisoformat(day), time="10:00", side=side,
                quantity=100, price="9", fees="0"))

        def owners(view):
            stock, = view["holdings"]
            return {p["strategy"]: (p["sessionId"],p["openingTradeId"],p["sessionSource"],p["sessionLinkReason"])
                    for p in stock["strategies"]}

        old = session("MANUAL")
        first = trade("value-open", old, "价值", "buy", "2025-01-02")
        trend = session("AUTO_SIGNAL")
        second = trade("trend-open", trend, "趋势", "buy", "2025-01-02")
        cut = datetime.now(timezone.utc)
        with patch("server.cockpit_market.market_view", return_value={"indices":[], "venues":[]}):
            frozen = capture(self.store, Capture(mode="offline", asOf=self.day, knownAt=cut))
        trade("value-close", old, "价值", "sell", "2025-01-03")
        new = session("MANUAL")
        third = trade("value-reopen", new, "价值", "buy", "2025-01-06")
        session("AUTO_SIGNAL")  # Independently triggered research on the same stock has no trade link.
        prior = {"价值":(old,first["id"],"MANUAL","explicit"),"趋势":(trend,second["id"],"AUTO_SIGNAL","explicit")}
        self.assertEqual(owners(self.view(at=cut)), prior)
        self.assertEqual(owners(read_captured(self.store, frozen["id"])["portfolio"]), prior)
        live = self.view()
        self.assertEqual(owners(live), {**prior,"价值":(new,third["id"],"MANUAL","explicit")})
        self.assertEqual(set(live["holdings"][0]["sessionIds"]), {trend,new})

    def test_one_account_real_prices_obligations_and_knowledge(self):
        start = datetime.now(timezone.utc)
        record_movement(self.store, "opening", CashMovement(mode="offline", date=self.trade_day,
                        kind="opening", amount=10000, note="测试"))
        for strategy, quantity, price in (("A", 10, 5), ("B", 20, 7)):
            record_fill(self.store, strategy, Fill(mode="offline", symbol=self.stock, date=self.trade_day,
                        side="buy", time="10:00", strategy=strategy, quantity=quantity, price=price, fees=0))
        self.assertEqual(self.view(at=start)["holdings"], [])
        before = self.view()
        self.assertIsNone(before["account"]["marketValue"])
        self.assertIsNone(before["holdings"][0]["changePct"])
        stamp = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00","Z")
        sample = {"result":"observed", "checkedAt":stamp, "quote":{
            "price":8, "date":self.trade_day.isoformat(), "kind":"daily", "source":"验证数据",
            "previousClose":6.4, "previousCloseDate":(self.trade_day-timedelta(days=1)).isoformat()}}
        with self.store._write() as conn:
            conn.execute(insert(monitor_samples).values(mode="offline", symbol=self.stock, minute=stamp[:16],
                         day=self.trade_day.isoformat(), recorded_at=stamp, sample=sample))
        view = self.view()
        self.assertEqual(view["account"]["totalAssets"], 10050)
        self.assertEqual((view["account"]["marketValue"], view["account"]["unrealized"]), (240, 50))
        stock, = view["holdings"]
        self.assertEqual((stock["changePct"], stock["value"], stock["required"]), (25, 240, True))
        self.assertEqual(stock["weightPct"], round(240 / 10050 * 100, 4))
        self.assertEqual([(s["strategy"], s["cost"], s["unrealized"]) for s in stock["strategies"]],
                         [("A",50,30),("B",140,20)])
        with self.assertRaises(HTTPException) as err:
            unwatch(self.stock, self.request, "offline")
        self.assertEqual(err.exception.status_code, 409)
        self.assertEqual(self.view("tushare")["holdings"], [])
        opt = "000001.SZ"
        watch(opt,self.request,"offline")
        enabled = datetime.now(timezone.utc)
        unwatch(opt,self.request,"offline")
        self.assertEqual([s["symbol"] for s in self.view(at=enabled)["watchlist"]], [opt])
        self.assertEqual(self.view()["watchlist"], [])
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(snapshots)), 0)

    def test_frameworks_reports_and_task_state_cannot_appear_before_observation(self):
        watch(self.stock,self.request,"offline")
        before = datetime.now(timezone.utc)
        instance = configure(self.stock, InstanceInput(samplingPeriod="1m"), self.request)
        when_enabled = datetime.now(timezone.utc)
        set_enabled(self.stock, instance["instanceId"], EnabledInput(enabled=False), self.request)
        self.assertEqual(self.view(at=before)["watchlist"][0]["frameworks"], [])
        self.assertEqual(self.view(at=when_enabled)["watchlist"][0]["frameworks"][0]["instanceId"],instance["instanceId"])
        self.assertEqual(self.view()["watchlist"][0]["frameworks"], [])
        data = {"mode":"offline","symbol":self.stock,"date":self.trade_day.isoformat(),"question":"测试"}
        job = self.store.enqueue(data,{})
        queued = datetime.now(timezone.utc)
        claimed = self.store.claim()
        running = datetime.now(timezone.utc)
        self.store.cancel(job["id"])
        cancelling = datetime.now(timezone.utc)
        self.store.finish(job["id"], claimed["lease"], final_event={"seq":0,"event":{"type":"turn.cancelled"}})
        for at, expected in ((before,None),(queued,"queued"),(running,"running"),(cancelling,"cancelling"),(None,"cancelled")):
            state = next((e["status"] for e in self.view(at=at)["events"] if e["runId"]==job["id"]),None)
            self.assertEqual(state,expected)
        job2 = self.store.enqueue(dict(data, question="新报告"),{})
        owner = self.store.claim()
        self.store.finish(job2["id"], owner["lease"], report={"title":"校勘结果","text":"样例"})
        self.assertEqual([e["title"] for e in self.view()["events"] if e["kind"]=="report"], ["校勘结果"])
        self.assertEqual(self.view("tushare")["events"], [])
        self.assertFalse(any(e["kind"]=="report" for e in self.view(at=queued)["events"]))

    def test_signals_are_bound_to_observed_study_and_replaced_by_empty_revision(self):
        watch(self.stock, self.request, "offline")
        job = self.store.enqueue({"mode":"offline","symbol":self.stock,"date":self.trade_day.isoformat(),
                                  "question":"结构阶段"}, {})
        owner = self.store.claim()
        before = datetime.now(timezone.utc)
        stamp = self.trade_day.isoformat() + "T07:00:00Z"
        method = {"symbol":self.stock,"as_of":stamp,"rule_version":"chanlun-library-v1","signals":[{
            "kind":"S3","id":"sample-1","status":"candidate","available_at":stamp,
            "rule_version":"A06-test","quality":"experimental"}]}
        def observe(seq):
            at = max(datetime.now(timezone.utc), before + timedelta(microseconds=seq+1)).isoformat().replace("+00:00","Z")
            self.store.event(job["id"], owner["lease"], {"seq":seq,"ts":at,"event":{"type":"tool.completed"}},
                extension={"evidence":"e1","tool":"analyze_chan","payload":{"details":{"snapshot":method}}})
        observe(0)
        recorded = datetime.now(timezone.utc)
        self.assertIsNone(self.view(at=before)["watchlist"][0]["signal"])
        view = self.view(at=recorded)
        signal = view["watchlist"][0]["signal"]
        self.assertEqual((signal["sourceTool"], signal["engineVersion"], signal["ruleVersion"], signal["evidence"]),
                         ("analyze_chan", "chanlun-library-v1", "A06-test", "e1"))
        self.assertEqual(signal["status"], "candidate")
        self.assertEqual(signal["runId"], job["id"])
        self.assertFalse(signal["reportAvailable"])
        self.assertEqual([(r["kind"],r["runId"]) for r in view["alerts"]], [("signal",job["id"])])
        method["signals"] = []
        observe(1)
        self.assertIsNone(self.view()["watchlist"][0]["signal"])
        self.assertEqual(self.view(at=recorded)["watchlist"][0]["signal"]["kind"], "S3")
        method["signals"] = [{"kind":"S1","id":"sample-2","status":"confirmed","available_at":stamp}]
        observe(2)
        before_report = datetime.now(timezone.utc)
        self.store.finish(job["id"], owner["lease"], report={
            "title":"专项研究","parts":[{"kind":"para","runs":[{"text":"已归档的研究报告。"}]}]})
        self.assertFalse(self.view(at=before_report)["watchlist"][0]["signal"]["reportAvailable"])
        self.assertTrue(self.view()["watchlist"][0]["signal"]["reportAvailable"])

    def test_verified_prior_close_for_intraday_percentage(self):
        cal = {"rows":[{"exchange":"SSE","cal_date":"20261202","is_open":"1","pretrade_date":"20261201"}]}
        minutes = {"dataVersion":"m2","rows":[{"symbol":self.stock,"tradeDate":"2026-12-02",
            "bar":{"close":"7.00"},"source":"行情","releaseId":12,"minuteEndAt":"2026-12-02T02:01:00Z"}]}
        now = datetime.fromisoformat("2026-12-02T10:01:45+08:00")
        for actual, expected in (("20261201","6.50"),("20261130",None)):
            daily = {"dataVersion":"d1","source":"行情","rows":[
                {"ts_code":self.stock,"trade_date":actual,"close":"6.50"}]}
            with patch("server.position_monitor._read_monitor",side_effect=[cal, minutes, daily]):
                quote = shared_quote(self.stock,now)
            self.assertEqual(quote["kind"],"minute")
            self.assertEqual(quote.get("previousClose"),expected)
