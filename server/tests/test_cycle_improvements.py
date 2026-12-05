import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import insert

from server import cycle_improvements as improvements
from server import framework_instances as frameworks
from server import research_cycles as cycles
from server.store import Store, price_series, tasks


class ImprovementTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store("sqlite:///" + (Path(directory.name) / "reviews.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.stock = "601398.SH"
        self.sid = self.research("initial", "2025-11-03")
        self.research("follow", "2025-11-07", self.sid)
        with self.store._write() as conn:
            decision = cycles.save_decision(conn, self.sid,
                cycles.DecisionInput(runId="initial", action="abstain", reason="等待成交量确认。"), "decide")
            self.review = cycles.save_review(conn, self.sid, cycles.ReviewInput(
                decisionId=decision["id"], followupRunId="follow", asOf=date(2025,11,7), summary="对照冻结行情。",
                issues={k:"未发现偏差。" for k in ("algorithm","rule","analysis","execution")},
                suggestions=["改进量能验证。", "纳入更多样本。"]), "review")["id"]
            self.closed = cycles.close_cycle(conn, self.sid,
                cycles.CloseInput(reviewId=self.review,reason="复盘完成。"), "close")["closedAt"]

    def research(self, rid, day, sid=None, *, stock=None, mode="offline", proof="price", report=True):
        stock = stock or self.stock
        with self.store._write() as conn:
            stamp = day + "T08:00:00Z"
            values = {"symbol": stock, "mode": mode, "date": day}
            if not sid:
                sid = self.store._create_session(conn, values, stamp)
            conn.execute(insert(tasks).values(id=rid,input=values,status="succeeded",created_at=stamp,
                         report={"text":"研究原文 " + rid} if report else None))
            self.store._link_run(conn,sid,rid)
            if proof == "framework":
                data = {"symbol":stock,"asOf":day,"samplingPeriod":"1d","summary":{"counts":{"bars":43}}}
                conn.execute(insert(frameworks.instances).values(id="state-"+rid,symbol=stock,definition={},enabled=True))
                frameworks.attach(conn,rid,[frameworks.pack_observation("state-"+rid,data)])
            elif proof:
                conn.execute(insert(price_series).values(task=rid,seq=1,snapshot={"symbol": stock, "asOf":day,"source":"归档",
                         "evidence":"e1","bars":[{"date":day,"close":10 if proof == "price" else None}]}))
        return sid

    def validate(self,sid,rid,key,*,index=0,outcome="accept",reason="另一会话的冻结日线支持此项改进。"):
        with self.store._write() as conn:
            return improvements.validate_improvement(conn,self.sid,self.review,index,
                improvements.ValidationInput(outcome=outcome,reason=reason,sampleSessionId=sid,sampleRunId=rid),key)

    def view(self,offset=0,limit=20):
        with self.store.db.connect() as conn:
            return improvements.list_improvements(conn,self.sid,self.review,offset,limit)

    def test_closed_review_accept_and_reject_require_independent_historical_evidence(self):
        earlier = self.research("earlier", "2025-10-31")
        older = self.research("older-framework", "2025-10-29", proof="framework")
        invalid = [
            (self.sid,"initial"),
            (self.research("same-day","2025-11-03"),"same-day"),
            (self.research("future","2025-11-04"),"future"),
            (self.research("other-stock","2025-10-30",stock="000001.SZ"),"other-stock"),
            (self.research("not-offline","2025-10-30",mode="tushare"),"not-offline"),
            (self.research("empty","2025-10-30",proof=None),"empty"),
            (self.research("bad-price","2025-10-30",proof="damaged"),"bad-price"),
            (self.research("no-report","2025-10-30",report=False),"no-report"),
            (older, "earlier"),
        ]
        for sid,rid in invalid:
            with self.subTest(rid=rid), self.assertRaises(HTTPException):
                self.validate(sid,rid,"decision")
        page = self.view(limit=1)
        self.assertEqual([r["runId"] for r in page["samples"]], ["earlier"])
        self.assertTrue(page["hasMoreSamples"])
        self.assertEqual(self.view(1,1)["samples"][0]["evidence"]["kind"], "framework")
        a = self.validate(earlier,"earlier","decision")
        b = self.validate(older,"older-framework","second",index=1,outcome="reject",reason="历史样本不支持。")
        self.assertIn("earlier/evidence", a["sample"]["evidenceUrl"])
        self.assertIn("/frameworks/state-older-framework",b["sample"]["evidenceUrl"])
        self.assertEqual(self.validate(earlier,"earlier","decision"),a)
        self.assertEqual([s["decision"] for s in self.view()["suggestions"]],[a,b])
        with self.store.db.connect() as conn:
            view = cycles.read_cycle(conn, self.sid)
            self.assertEqual(view["closedAt"],self.closed)
            self.assertEqual(view["reviews"][0]["suggestions"],["改进量能验证。","纳入更多样本。"])
            with self.assertRaises(HTTPException):
                improvements.list_improvements(conn,earlier,self.review)

    def test_two_reviewers_cannot_replace_a_recorded_verdict(self):
        sid = self.research("earlier","2025-10-30")
        def submit(outcome):
            try:
                return self.validate(sid,"earlier",outcome,outcome=outcome)["outcome"]
            except HTTPException as e:
                return e.status_code
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(submit,["accept","reject"]))
        self.assertIn(409,results)
        saved = self.view()["suggestions"][0]["decision"]
        self.assertIn(saved["outcome"],results)
        with self.assertRaises(HTTPException):
            self.validate(sid,"earlier",saved["outcome"],index=1,outcome=saved["outcome"])
        with self.assertRaises(HTTPException):
            self.validate(sid,"earlier","bad",index=-1)
