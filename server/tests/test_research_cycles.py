import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, insert, select

from server import research_cycles as cycles
from server import cockpit_archive, framework_instances, position_risk, research_materials
from server.automatic_research import rules, signals
from server.portfolio import Fill, ledger_query, record_fill
from server.portfolio_corrections import CorrectTrade, correct_trade
from server.portfolio_sessions import monitor_samples
from server.reviews import evaluations
from server.session_portfolio_archive import read_trades
from server.store import Store, price_series, session_archives, task_states, tasks


class ResearchCycleTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store("sqlite:///" + (Path(directory.name) / "sessions.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.stock = "601398.SH"
        self.inputs = {"symbol": self.stock, "mode": "offline"}
        self.sid = self.session()
        self.other = self.session()
        self.issues = {key: "已与冻结的报告、观察和成交逐项核对。" for key in ("algorithm", "rule", "analysis", "execution")}

    def session(self, source="MANUAL"):
        with self.store._write() as conn:
            return self.store._create_session(conn, self.inputs, "2025-01-01T00:00:00Z", source=source)

    def research(self, sid, rid, day, close=10, price_day=None, symbol=None, status="succeeded"):
        with self.store._write() as conn:
            stamp = day + "T08:00:00.000000Z"
            conn.execute(insert(tasks).values(id=rid, created_at=stamp, status=status,
                         input={**self.inputs, "date": day}, report={"text": "已归档的研究 " + rid}))
            self.store._link_run(conn, sid, rid)
            conn.execute(insert(task_states).values(task=rid, status=status, recorded_at=stamp, origin="transition"))
            if close is not None:
                conn.execute(insert(price_series).values(task=rid, seq=1, snapshot={
                    "symbol": symbol or self.stock, "asOf": day, "evidence": "e1", "source": "冻结测试日线",
                    "currency": "CNY", "priceBasis": "unadjusted", "bars": [{"date": price_day or day, "close": close}]}))

    def trade(self, sid, key, side, day, *, strategy="策略甲", price=10):
        return record_fill(self.store, key, Fill.model_validate({**self.inputs, "sessionId": sid, "side": side,
                    "date": day, "time": "10:15", "price": price, "fees": 1, "quantity": 100, "strategy": strategy}))

    def change(self, fn, sid, body, key):
        with self.store._write() as conn:
            return fn(conn, sid, body, key)

    def decision(self, action, run="initial", sid=None, key="decision"):
        return self.change(cycles.save_decision, sid or self.sid, cycles.DecisionInput(
                           runId=run, action=action, reason="按照当时的报告作出人工决定。"), key)

    def review(self, did, day="2025-11-07", follow=None, key="review", sid=None):
        return self.change(cycles.save_review, sid or self.sid, cycles.ReviewInput(decisionId=did, asOf=date.fromisoformat(day),
                    followupRunId=follow, summary="根据冻结证据复核。", issues=self.issues, suggestions=["扩大验证样本。"]), key)

    def close(self, rid, key="close", reason="人工确认复盘。"):
        return self.change(cycles.close_cycle, self.sid, cycles.CloseInput(reviewId=rid, reason=reason), key)

    def view(self):
        with self.store.db.connect() as conn:
            return cycles.read_cycle(conn, self.sid)

    def test_trade_review_is_session_specific_fee_inclusive_and_frozen(self):
        self.research(self.sid, "initial", "2025-11-03")
        self.research(self.other, "foreign", "2025-11-03")
        did = self.decision("trade")["id"]
        self.trade(self.sid, "open", "buy", "2025-11-04")
        self.trade(self.other, "foreign-open", "buy", "2025-11-04", strategy="另一策略")
        with self.assertRaises(HTTPException):
            self.review(did)
        self.trade(self.sid, "sell", "sell", "2025-11-06", price=12)
        with self.store._write() as conn:
            for day in ("03", "05", "07"):
                at = "2025-11-" + day + "T00:10"
                conn.execute(insert(monitor_samples).values(mode="offline", symbol=self.stock, minute=at, day=at[:10],
                             recorded_at=at + ":00Z", sample={"result": "failed", "reason": "行情中断", "quantity": 999}))
        with patch("server.cycle_prices.collect_cycle_prices",return_value=({}, None, None)) as quotes:
            result = self.review(did)
            self.assertEqual(quotes.call_args.args[2:4], ("2025-11-04", "2025-11-06"))
        self.assertEqual(result["metrics"]["totals"]["realized"], 198)
        self.assertIsNone(result["metrics"]["drawdown"]["maxPct"])
        evidence = result["evidence"]
        self.assertEqual(len(evidence["trades"]), 2)
        self.assertEqual([r["runId"] for r in evidence["runs"]], ["initial"])
        self.assertEqual([r["day"] for r in evidence["monitorAlerts"]], ["2025-11-05"])
        self.assertNotIn("quantity", evidence["monitorAlerts"][0])
        archive = self.close(result["id"])
        with patch("server.cycle_prices.collect_cycle_prices", side_effect=AssertionError("closed review was recomputed")):
            self.assertEqual(self.view()["metrics"], result["metrics"])
        self.assertEqual(self.view()["archivedAt"], archive["closedAt"])
        self.assertEqual(self.close(result["id"]), archive)
        with self.assertRaises(HTTPException):
            self.decision("trade", key="later")

    def test_corrected_execution_requires_new_review_and_preserves_original_evidence(self):
        self.research(self.sid, "initial", "2025-11-03")
        decision = self.decision("trade")["id"]
        self.trade(self.sid, "opening", "buy", "2025-11-04")
        sale = self.trade(self.sid, "closing", "sell", "2025-11-06", price=12)
        self.enterContext(patch("server.cycle_prices.collect_cycle_prices", return_value=({}, None, None)))
        original = self.review(decision)
        replacement = {key: sale.get(key) for key in Fill.model_fields}
        correct_trade(self.store, sale["id"], "confirm-correction", CorrectTrade.model_validate({
            "expectedRevision": 1, "reason": "交割单卖价为十一元。", "replacement": {**replacement, "price": "11"},
        }))
        current = self.view()
        self.assertEqual(current["state"], "open")
        self.assertEqual(current["reviews"][-1]["metrics"]["totals"]["realized"], 198)
        self.assertEqual(current["reviews"][-1]["evidence"]["trades"][-1]["revision"], 1)
        self.assertEqual(current["metrics"]["totals"]["realized"], 98)
        self.assertEqual(current["evidence"]["trades"][-1]["revision"], 2)
        with self.assertRaises(HTTPException):
            self.close(original["id"])
        revised = self.review(decision, key="review-correction")
        self.assertEqual(self.close(revised["id"])["reviewId"], revised["id"])

    def test_session_archive_pages_visible_revisions_and_discovers_voids(self):
        request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))
        day = date.fromisoformat("2025-11-07")
        def run(name, at):
            self.research(self.sid, name, day.isoformat())
            with self.store._write() as conn:
                conn.execute(tasks.update().where(tasks.c.id == name).values(created_at=at))
        def page(run_id, **kwargs):
            return read_trades(request, self.sid, run_id, day, **kwargs)
        with patch("server.portfolio_sessions.utc_stamp", return_value="2025-11-04T04:00:00.000000Z"):
            fill = self.trade(self.sid, "open-a", "buy", "2025-11-04")
            foreign = self.trade(self.other, "open-b", "buy", "2025-11-04", strategy="乙")
        first, second = "2025-11-06T07:00:00.000000Z", "2025-11-07T05:00:00.000000Z"
        with patch("server.portfolio_corrections.utc_stamp", return_value=first):
            replacement = {k: fill.get(k) for k in Fill.model_fields}
            correct_trade(self.store, fill["id"], "amend", CorrectTrade.model_validate({
                "expectedRevision":1, "reason":"核对原始买价", "replacement":{**replacement, "price":"9"}}))
        with patch("server.portfolio_corrections.utc_stamp", return_value=second):
            correct_trade(self.store, fill["id"], "void", CorrectTrade(expectedRevision=2,
                reason="交割单撤销此笔记录", replacement=None))
        run("pre-void", first)
        run("post-void", second)
        old = page("pre-void", tradeId=fill["id"])
        self.assertEqual([(r["revision"],r["status"]) for r in old["items"]], [(1,"superseded"),(2,"active")])
        self.assertEqual(page("post-void")["items"], [])
        self.assertEqual(page("post-void")["voidedCount"], 1)
        self.assertEqual(page("post-void",includeVoided=True)["items"][0]["status"], "voided")
        numbered = [page("post-void", tradeId=fill["id"], offset=n, limit=1) for n in range(3)]
        self.assertEqual([p["nextOffset"] for p in numbered], [1, 2, None])
        self.assertEqual([(p["items"][0]["status"],p["items"][0]["price"]) for p in numbered],
                         [("superseded",10),("superseded",9),("voided",9)])
        self.assertEqual(numbered[-1]["items"][0]["correctionReason"], "交割单撤销此笔记录")
        self.assertNotIn("judgment", numbered[-1]["items"][0])
        with self.assertRaises(HTTPException) as denied:
            page("post-void", tradeId=foreign["id"])
        self.assertEqual(denied.exception.status_code, 404)

    def test_fixed_price_alerts_keep_their_own_session_and_rule_after_sale(self):
        self.research(self.sid, "initial", "2025-11-03")
        decision_id = self.decision("trade")["id"]
        now = datetime.fromisoformat("2025-11-04T12:00:00+08:00")
        self.enterContext(patch.object(position_risk, "_now", side_effect=lambda: now))
        self.enterContext(patch("server.portfolio_sessions.utc_stamp", side_effect=lambda: position_risk._stamp(now)))
        for sid, strategy in ((self.sid, "策略甲"), (self.other, "策略乙")):
            self.trade(sid, "buy-" + strategy, "buy", "2025-11-04", strategy=strategy)
            with self.store._write() as conn:
                revision = position_risk.read_risk(conn, "offline", self.stock, strategy)["revision"]
                position_risk.set_risk(conn, "offline", self.stock, strategy, position_risk.RiskInput(
                    expectedRevision=revision, stopLoss="9", takeProfit=None, reason=strategy), strategy)
        now = now.replace(hour=15, minute=1)
        quote = {"kind": "saved-daily", "date": "2025-11-04", "price": "8.5", "currency": "CNY",
                 "priceBasis": "unadjusted", "source": "隔离账本测试", "dataVersion": "offline/e1",
                 "quotedAt": now.replace(minute=0).isoformat(), "availableAt": now.isoformat()}
        with self.store._write() as conn:
            sample = {"checkedAt": now.isoformat(), "asOf": "2025-11-04", "result": "observed", "quote": quote}
            position_risk.evaluate_rules(conn, "offline", self.stock, sample, conn.execute(ledger_query("offline")).mappings())
            fired = position_risk.read_risk(conn, "offline", self.stock, "策略甲")["lastEvaluation"]
            self.assertIsNotNone(fired["alertId"])
        now = datetime.fromisoformat("2025-11-06T11:00:00+08:00")
        self.trade(self.sid, "sell", "sell", "2025-11-06")
        with patch("server.cycle_prices.collect_cycle_prices", return_value=({}, None, None)):
            review = self.review(decision_id)
        alerts = review["evidence"]["monitorAlerts"]
        self.assertEqual([(a["strategy"], a["alertId"]) for a in alerts], [("策略甲", fired["alertId"])])
        self.assertEqual(alerts[0]["riskEvidence"]["rule"]["sessionId"], self.sid)
        self.assertEqual(alerts[0]["riskEvidence"]["evaluation"]["quote"]["dataVersion"], "offline/e1")

    def test_no_trade_requires_frozen_later_observation_from_this_session_and_stock(self):
        self.research(self.sid, "initial", "2025-11-03")
        self.research(self.other, "foreign", "2025-11-07")
        self.trade(self.other, "foreign-open", "buy", "2025-11-04")
        self.research(self.sid, "old-bars", "2025-11-04", price_day="2025-11-03")
        self.research(self.sid, "other-stock", "2025-11-05", symbol="000001.SZ")
        self.research(self.sid, "future-bars", "2025-11-05", price_day="2025-11-06")
        self.research(self.sid, "follow", "2025-11-07")
        did = self.decision("abstain")["id"]
        for follow in (None, "initial", "old-bars", "foreign", "other-stock", "future-bars"):
            with self.subTest(follow=follow), self.assertRaises(HTTPException):
                self.review(did, follow=follow)
        result = self.review(did, follow="follow")
        self.assertEqual(result["metrics"]["status"], "no_trades")
        self.assertEqual(result["decision"]["reason"], self.view()["decisions"][0]["reason"])
        self.assertEqual(self.view()["state"], "reviewed")
        self.assertEqual(self.close(result["id"])["reviewId"], result["id"])

    def test_each_review_is_bound_to_latest_decision_runs_and_fills(self):
        self.research(self.sid, "initial", "2025-11-03")
        self.research(self.sid, "follow", "2025-11-07")
        did = self.decision("abstain")["id"]
        result = self.review(did, follow="follow")
        self.research(self.sid, "new", "2025-11-10")
        self.assertEqual(self.view()["state"], "open")
        with self.assertRaises(HTTPException):
            self.close(result["id"])
        self.assertIsNone(self.view()["archivedAt"])
        did2 = self.decision("abstain", key="revised")["id"]
        with self.assertRaises(HTTPException):
            self.review(did, follow="new", day="2025-11-10", key="retry")
        result2 = self.review(did2, follow="new", day="2025-11-10", key="second")
        self.trade(self.sid, "late-fill", "buy", "2025-11-04")
        with self.assertRaises(HTTPException):
            self.close(result2["id"])

    def test_archived_trade_import_without_research_preserves_old_archive_time(self):
        self.sid = self.session(source="TRADE_IMPORT")
        self.trade(self.sid, "buy", "buy", "2025-11-04")
        self.trade(self.sid, "sell", "sell", "2025-11-05")
        old = self.store.archive_session(self.sid)["archivedAt"]
        self.assertEqual(self.view()["state"], "open")
        with self.assertRaises(HTTPException):
            self.decision("abstain", None)
        decision = self.decision("trade", None)
        review = self.review(decision["id"])
        self.assertEqual(review["evidence"]["runs"], [])
        self.assertIsNone(decision["researchAsOf"])
        closed = self.close(review["id"])
        self.assertEqual(closed["archivedAt"], old)
        self.assertNotEqual(closed["closedAt"], old)

    def test_concurrency_input_guards_and_rollback(self):
        self.research(self.sid, "initial", "2025-11-03")
        self.research(self.sid, "follow", "2025-11-07")
        with ThreadPoolExecutor(max_workers=2) as pool:
            decisions = list(pool.map(lambda _: self.decision("abstain"), range(2)))
        self.assertEqual(decisions[0], decisions[1])
        with self.assertRaises(HTTPException):
            self.decision("trade")
        with self.assertRaises(HTTPException):
            self.review(decisions[0]["id"], day="2099-01-01", follow="follow")
        with self.assertRaises(ValidationError):
            cycles.Issues.model_validate({**self.issues, "algorithm": "  "})
        with self.assertRaises(HTTPException):
            cycles._operator(SimpleNamespace(headers={"sec-fetch-site": "cross-site"}), "user")
        result = self.review(decisions[0]["id"], follow="follow")
        with patch("server.research_cycles._save", side_effect=RuntimeError("interrupted after archive insert")):
            with self.assertRaises(RuntimeError):
                self.close(result["id"])
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(session_archives)), 0)
        self.assertEqual(self.close(result["id"])["reviewId"], result["id"])

    def test_explicit_approval_of_single_report_creates_linked_review_and_is_retryable(self):
        self.research(self.sid, "initial", "2025-11-03")
        self.research(self.sid, "follow", "2025-11-07")
        did = self.decision("abstain")["id"]
        original = self.review(did, follow="follow")
        self.research(self.sid, "approval-run", "2025-11-07")
        with self.store.db.connect() as conn:
            receipt = cycles.run_receipt(conn, self.sid, "approval-run")
            with self.assertRaises(HTTPException):
                cycles.run_receipt(conn, self.other, "approval-run")

        def approve(digest, note):
            with self.store._write() as conn:
                return cycles.close_after_refresh(conn, self.sid, cycles.CloseInput(reviewId=original["id"], reason="确认关闭。"),
                    "operator-closure", acknowledged_run="approval-run", expected_digest=digest, operator_note=note)

        for digest, note in (("a" * 64, "未变更判断。"), (receipt["reportDigest"], "   ")):
            with self.assertRaises(HTTPException):
                approve(digest, note)
        with self.assertRaises(HTTPException):
            self.close(original["id"])
        self.assertEqual(len(self.view()["reviews"]), 1)
        result = approve(receipt["reportDigest"], "已阅读追加报告，与原决策一致。")
        self.assertEqual(approve(receipt["reportDigest"], "已阅读追加报告，与原决策一致。"), result)
        reviewed = self.view()["reviews"][-1]
        self.assertEqual(reviewed["id"], result["reviewId"])
        self.assertEqual(reviewed["reviewedChange"]["previousReviewId"], original["id"])
        self.assertEqual(reviewed["reviewedChange"]["reportDigest"], receipt["reportDigest"])
        self.assertEqual(len(self.view()["reviews"]), 2)

    def test_refresh_rejects_changed_scope_and_multiple_new_runs(self):
        self.research(self.sid, "initial", "2025-11-03")
        self.research(self.sid, "follow", "2025-11-07")
        did = self.decision("abstain")["id"]
        original = self.review(did, follow="follow")

        def reject(run):
            with self.store._write() as conn:
                receipt = cycles.run_receipt(conn, self.sid, run)
                with self.assertRaises(HTTPException):
                    cycles.close_after_refresh(conn, self.sid, cycles.CloseInput(reviewId=original["id"], reason="关闭"),
                        "operator-check", acknowledged_run=run, expected_digest=receipt["reportDigest"], operator_note="已补充复核")
        self.research(self.sid, "later-date", "2025-11-10")
        reject("later-date")
        self.research(self.sid, "second-new-run", "2025-11-07")
        reject("second-new-run")
        self.assertEqual(len(self.view()["reviews"]), 1)
        self.assertIsNone(self.view()["closedAt"])

    def test_references_link_versions_signals_cockpit_and_review_evaluations(self):
        import hashlib
        import zlib
        self.research(self.sid, "initial", "2025-11-03")
        self.research(self.sid, "follow", "2025-11-07")
        self.research(self.other, "foreign", "2025-11-07")
        with self.store._write() as conn:
            now = "2025-11-07T07:40:00Z"
            conn.execute(insert(rules).values(id="rule", symbol=self.stock, mode="offline", strategy="入场", config={},
                         enabled=True, revision="rev", since=now, checked=now))
            conn.execute(insert(signals).values(id="sig", rule="rule", revision="rev", day="2025-11-03", known=now,
                         detected=now, status="queued", context={"strategy":"入场","sourceObservationId":"frozen"}, run="initial"))
            conn.execute(insert(framework_instances.instances).values(id="instance", symbol=self.stock, definition={}, enabled=True))
            capture = framework_instances.pack_observation("instance", {"frameworkId":"chanlun","symbol":self.stock,
                                                     "barCount":12,"asOf":"2025-11-03","dataVersion":"v1"})
            framework_instances.attach(conn, "initial", [capture])
            conn.execute(insert(research_materials.texts).values(material="skill.demo",version="a"*64,
                    kind="skill",owner="demo",label="归档说明",content="内容"))
            conn.execute(insert(research_materials.captures).values(task="initial"))
            conn.execute(insert(research_materials.bindings).values(task="initial",material="skill.demo",version="a"*64,
                         ordinal=0,updated=now))
            snapshot={"asOf":"2025-11-03","knownAt":now,"portfolio":{"alerts":[
                {"symbol":self.stock,"sessionId":self.sid,"runId":"initial","kind":"signal","message":"归档卖点","at":now},
                {"symbol":self.stock,"sessionId":self.other,"runId":"foreign","kind":"signal","message":"外部会话","at":now}]}}
            raw = cockpit_archive.canonical(snapshot)
            ref = hashlib.sha256(raw).hexdigest()
            conn.execute(insert(cockpit_archive.snapshots).values(id=ref,mode="offline",trade_date="2025-11-03",
                         known_at=now,captured_at=now,payload=zlib.compress(raw)))
            conn.execute(insert(cockpit_archive.run_context).values(task="initial",snapshot=ref))
            for verification in ("follow", "foreign"):
                conn.execute(insert(evaluations).values(id=verification,request_key=verification,task="initial",
                         created_at=now,result={"verificationTaskId":verification,"asOf":"2025-11-07","summary":{"matured":1}}))
        did = self.decision("abstain")["id"]
        evidence = self.review(did, follow="follow")["evidence"]
        self.assertEqual(evidence["signals"][0]["sourceObservationId"], "frozen")
        self.assertEqual(evidence["materials"][0]["version"], "a"*64)
        self.assertEqual(evidence["frameworks"][0]["observationId"], capture[1])
        self.assertEqual([r["kind"] for r in evidence["monitorAlerts"]], ["signal"])
        self.assertEqual(evidence["cockpits"][0]["snapshotId"],ref)
        self.assertEqual([r["id"] for r in evidence["evaluations"]], ["follow"])
