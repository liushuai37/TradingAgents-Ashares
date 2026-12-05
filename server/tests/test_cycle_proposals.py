from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from fastapi import HTTPException
from sqlalchemy import insert

from server import cycle_proposals as proposals, research_cycles as cycles, session_proposals as ledger
from server.store import Store, price_series


class CycleProposalTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store("sqlite:///" + (Path(tmp.name) / "desk.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)), headers={})
        self.input = dict(symbol="601398.SH", mode="offline", date="2026-12-01", question="观察")
        self.initial = self.store.enqueue(self.input, {})
        self.sid = self.initial["sessionId"]
        lease = self.store.claim()["lease"]
        self.store.finish(self.initial["id"], lease, report={"text":"原始研究"})
        with self.store._write() as conn:
            self.decision = cycles.save_decision(conn,self.sid,cycles.DecisionInput(
                runId=self.initial["id"], action="abstain", reason="等待后续观察"),"initial")
        self.anchor = self.store.enqueue({**self.input,"date":"2026-12-02"}, {}, session_id=self.sid)
        self.rid = self.anchor["id"]
        self.lease = self.store.claim()["lease"]

    def test_operator_approval_records_decision_once_via_shared_service(self):
        body = {"runId":self.initial["id"],"action":"abstain","reason":"维持观察决定"}
        with self.assertRaises(HTTPException):
            proposals.draft(self.sid,self.rid,"record_decision",body,self.request,"invalid")
        p = proposals.draft(self.sid,self.rid,"record_decision",body,self.request,self.lease)
        self.assertEqual(proposals.draft(self.sid,self.rid,"record_decision",body,self.request,self.lease),p)
        self.assertEqual(ledger.list_proposals(self.sid,self.request,"pending",0,20)["proposals"],[])
        self.assertEqual(proposals.pending(self.sid,self.request,"pending",0,20)["proposals"],[p])
        with self.assertRaises(HTTPException):
            ledger.decide(self.sid,p["id"],"confirm",self.request,"user")
        with self.assertRaises(HTTPException):
            proposals.decide(self.sid,p["id"],"confirm",self.request,None,"bot")
        receipt = proposals.decide(self.sid,p["id"],"confirm",self.request,None,"user")
        self.assertEqual(proposals.decide(self.sid,p["id"],"confirm",self.request,None,"user"),receipt)
        with self.store.db.connect() as conn:
            self.assertEqual(cycles._last(conn,self.sid,"decision")["id"],receipt["resultId"])

    def test_original_knowledge_boundary_excludes_later_reviews_and_foreign_records(self):
        future = datetime.now(timezone.utc) + timedelta(minutes=1)
        other = self.store.enqueue(self.input, {})
        with self.store._write() as conn:
            for key,sid,stamp in (("later",self.sid,future.isoformat()),
                                  ("foreign",other["sessionId"],self.decision["recordedAt"])):
                conn.execute(insert(cycles.entries).values(id=key, session_id=sid,kind="review",request_key=key,
                    fingerprint="f"*64,payload={"id":key,"summary":"不可读","asOf":"2026-12-01","recordedAt":stamp}))
        p = proposals.cycle_history(self.sid,self.rid,date(2026,12,2),self.request,0,20)
        self.assertEqual([r["id"] for r in p["records"]],[self.decision["id"]])
        for ref in ("later","foreign"):
            with self.assertRaises(HTTPException):
                proposals.draft(self.sid,self.rid,"close_research_cycle",
                                {"reviewId":ref,"reason":"复核"},self.request,self.lease)
        body = {"decisionId":self.decision["id"],"followupRunId":self.rid,"asOf":"2026-12-02",
                "summary":"等待复核","issues":dict.fromkeys(["algorithm","rule","analysis","execution"],"已留存")}
        for changes in ({"asOf":"2026-12-03"}, {"followupRunId":other["id"]}):
            with self.assertRaises(HTTPException):
                proposals.draft(self.sid,self.rid,"record_review",{**body,**changes},self.request,self.lease)
        p = proposals.draft(self.sid,self.rid,"record_review",body,self.request,self.lease)
        self.assertEqual(proposals.decide(self.sid,p["id"],"reject",self.request,None,"user")["status"],"rejected")

    def test_close_proposal_requires_the_actual_new_report_and_a_human_note(self):
        self.store.finish(self.rid, self.lease, report={"text":"后续行情"})
        with self.store._write() as conn:
            conn.execute(insert(price_series).values(task=self.rid,seq=1,snapshot={
                "symbol":self.input["symbol"],"asOf":"2026-12-02","source":"冻结行情样例",
                "evidence":"e1","currency":"CNY","priceBasis":"unadjusted",
                "bars":[{"date":"2026-12-02","close":9.1}]}))
            review = cycles.save_review(conn,self.sid,cycles.ReviewInput(
                decisionId=self.decision["id"], asOf="2026-12-02", followupRunId=self.rid,
                summary="核对放弃交易后的走势",issues=dict.fromkeys(["algorithm","rule","analysis","execution"],"已核对")),
                "verify")
        last = self.store.enqueue({**self.input,"date":"2026-12-02","question":"核对复盘并提出关闭草稿"},
                                  {},session_id=self.sid)
        owner = self.store.claim()["lease"]
        p = proposals.draft(self.sid,last["id"],"close_research_cycle",
                            {"reviewId":review["id"],"reason":"请求核对本轮归档"},self.request,owner)
        self.store.finish(last["id"],owner,report={"text":"核对已保存的成交和观察"})
        published, = proposals.pending(self.sid,self.request,"pending",0,20)["proposals"]
        receipt = published["runReview"]
        self.assertEqual(receipt["runId"],last["id"])
        def confirm(ack):
            return proposals.decide(self.sid,p["id"],"confirm",self.request,ack,"user")
        with self.assertRaises(HTTPException):
            confirm(None)
        ack = proposals.Acknowledgement(acknowledgedRunId=last["id"],expectedReportDigest=receipt["reportDigest"],
                                        operatorNote="已阅读新增报告，维持放弃交易的判断。")
        with self.assertRaises(HTTPException):
            confirm(ack.model_copy(update={"expectedReportDigest":"f"*64}))
        result = confirm(ack)
        self.assertEqual(confirm(ack),result)
        with self.store.db.connect() as conn:
            final = cycles.read_cycle(conn,self.sid)
        self.assertEqual((final["state"], len(final["reviews"])),("closed",2))
        self.assertEqual(final["reviews"][-1]["reviewedChange"]["previousReviewId"],review["id"])
