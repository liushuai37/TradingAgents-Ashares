import hashlib
from datetime import date
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import delete
from server import material_proposals as edits, research_materials as library
from server.store import Store


class MaterialProposalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store("sqlite:///" + (Path(tmp.name) / "desk.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)), headers={})
        self.input = dict(symbol="601398.SH", date="2026-12-02", mode="offline", workflowId="price-review", question="核对研究方法")
        self.job = self.store.enqueue(self.input,{})
        self.sid, self.rid = self.job["sessionId"], self.job["id"]
        self.lease = self.store.claim()["lease"]
        self.mid = "skill.price-evidence-review"
        self.current = library.get_material(self.mid,self.request,version=None)
        self.body = edits.EditProposal(materialId=self.mid, baseVersion=self.current["version"],
                                       content="第一行：价格口径。\n第二行：使用发布时间。\n",reason="明确资料口径")

    def query(self, run=None, doc=None, offset=0, limit=2, day="2026-12-02"):
        return edits.frozen_text(self.sid,self.rid,date.fromisoformat(day),self.request,run,doc,offset,limit)

    def test_approved_text_enters_next_run_and_keeps_archived_original(self):
        proposed = edits.propose(self.sid,self.rid,self.body,self.request,self.lease)
        self.assertEqual(edits.propose(self.sid,self.rid,self.body,self.request,self.lease),proposed)
        self.assertEqual(proposed["status"],"pending")
        self.assertEqual(library.get_material(self.mid,self.request,version=None),self.current)
        draft, = edits.list_edits(self.request,"pending",0,20)["proposals"]
        self.assertEqual((draft["content"],draft["runId"]), (self.body.content,self.rid))
        with self.assertRaises(HTTPException):
            edits.decide(draft["id"],"confirm",self.request,"bot")
        approved = edits.decide(draft["id"],"confirm",self.request,"user")
        self.assertEqual(edits.decide(draft["id"],"confirm",self.request,"user"),approved)
        self.assertEqual(approved["resultVersion"],hashlib.sha256(self.body.content.encode()).hexdigest())
        self.assertEqual(self.query(doc=self.mid,limit=20)["text"], self.current["content"])
        self.store.finish(self.rid,self.lease,report={"text":"已保存"})
        previous = self.rid
        self.rid = self.store.enqueue({**self.input,"question":"复核新版"},{},session_id=self.sid)["id"]
        self.assertEqual(self.query(doc=self.mid)["text"], self.body.content)
        self.assertEqual(self.query(run=previous,doc=self.mid,limit=20)["text"],self.current["content"])
        foreign = self.store.enqueue(self.input,{})["id"]
        with self.assertRaises(HTTPException):
            self.query(run=foreign)
        with self.assertRaises(HTTPException):
            self.query(day="2026-12-01")
        first = self.query(limit=1)
        second = self.query(offset=first["nextOffset"],limit=1)
        self.assertNotEqual(first["materials"][0]["id"],second["materials"][0]["id"])

    def test_conflict_retains_draft_and_lease_scope_blocks_stale_runs(self):
        proposal = edits.propose(self.sid,self.rid,self.body,self.request,self.lease)
        with self.store._write() as conn:
            library.edit_material(conn,self.mid,self.current["version"],"并发编辑")
        with self.assertRaises(HTTPException) as mismatch:
            edits.decide(proposal["id"],"confirm",self.request,"user")
        self.assertEqual(mismatch.exception.status_code,409)
        self.assertEqual(edits.list_edits(self.request,"pending",0,20)["proposals"][0]["id"],proposal["id"])
        self.assertEqual(edits.decide(proposal["id"],"reject",self.request,"user")["status"],"rejected")
        with self.assertRaises(HTTPException):
            edits.propose(self.sid,self.rid,self.body,self.request,"stale-lease")
        forged = self.body.model_copy(update={"materialId":"unregistered"})
        with self.assertRaises(HTTPException):
            edits.propose(self.sid,self.rid,forged,self.request,self.lease)

    def test_only_captured_material_and_its_current_frozen_base_can_be_proposed(self):
        elsewhere = library.get_material("skill.chan-theory", self.request, version=None)
        other = self.body.model_copy(update={"materialId":elsewhere["id"], "baseVersion":elsewhere["version"]})
        with self.assertRaises(HTTPException) as denied:
            edits.propose(self.sid,self.rid,other,self.request,self.lease)
        self.assertEqual(denied.exception.status_code,403)
        with self.store._write() as conn:
            new = library.edit_material(conn,self.mid,self.current["version"],"已经发布的改动")
        # An old run has the earlier text; neither a guessed new digest nor a stale base can propose an overwrite.
        for version in (new["version"], self.current["version"]):
            with self.assertRaises(HTTPException) as conflict:
                edits.propose(self.sid,self.rid,self.body.model_copy(update={"baseVersion":version}),self.request,self.lease)
            self.assertEqual(conflict.exception.status_code,409)
        self.assertEqual(edits.list_edits(self.request,"pending",0,20)["proposals"],[])
        with self.store._write() as conn:
            conn.execute(delete(library.bindings).where(library.bindings.c.task==self.rid))
            conn.execute(delete(library.captures).where(library.captures.c.task==self.rid))
        with self.assertRaises(HTTPException) as legacy:
            edits.propose(self.sid,self.rid,self.body,self.request,self.lease)
        self.assertEqual(legacy.exception.status_code,403)
        with self.assertRaises(ValidationError):
            edits.EditProposal.model_validate({**self.body.model_dump(),"reason":" \t\n "})
