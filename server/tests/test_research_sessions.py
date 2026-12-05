import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import insert, update

from server.store import Store, tasks


class ResearchSessionTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.url = "sqlite:///" + (Path(folder.name) / "sessions.db").as_posix()
        self.store = self.open_store()
        self.data = {"symbol": "601398.SH", "mode": "offline", "date": "2026-12-02", "question": "研究走势"}
        self.config = {"workflow": {"id": "baseline"}}

    def open_store(self):
        store = Store(self.url)
        self.addCleanup(store.db.dispose)
        return store

    def complete(self, job, answer):
        claim = self.store.claim()
        self.assertEqual(claim["id"], job["id"])
        report = {"parts": [{"kind": "paragraph", "runs": [{"text": answer}]}]}
        self.assertTrue(self.store.finish(job["id"], claim["lease"], report=report))

    def test_continuation_is_fenced_and_replayable_on_restart(self):
        initial = self.store.enqueue(self.data, self.config, "initial")
        session_id = initial["sessionId"]
        self.assertEqual(self.store.session(session_id)["status"], "created")
        follow = dict(self.data, question="成交量呢")
        with self.assertRaises(HTTPException) as busy:
            self.store.enqueue(follow, {}, session_id=session_id)
        self.assertEqual(busy.exception.status_code, 409)
        self.complete(initial, "原报告结论")
        self.assertEqual(self.store.session(session_id)["status"], "suspended")
        other = self.store.enqueue(self.data, self.config)
        self.assertNotEqual(other["sessionId"], session_id)
        self.complete(other, "另一个会话的报告")
        with self.assertRaises(HTTPException):
            self.store.enqueue(dict(follow, symbol="600000.SH"), {}, session_id=session_id)
        with self.assertRaises(HTTPException):
            self.store.enqueue(dict(follow, mode="tushare"), {}, session_id=session_id)
        with ThreadPoolExecutor(3) as pool:
            submitted = list(pool.map(
                lambda _: self.store.enqueue(follow, {}, "follow", session_id=session_id), range(6)))
        job = submitted[0]
        self.assertEqual(len({j["id"] for j in submitted}), 1)
        self.assertEqual((job["sessionId"], job["runNumber"], job["config"]), (session_id, 2, self.config))
        reopened = self.open_store()
        self.assertEqual(reopened.existing_request(follow, "follow", session_id=session_id)["id"], job["id"])
        with self.assertRaises(HTTPException):
            reopened.existing_request(follow, "follow", session_id=other["sessionId"])
        self.assertEqual(reopened.session_context(job["id"]), {"sessionId": session_id, "runs": [
            {"runId": initial["id"], "date": self.data["date"], "question": self.data["question"],
             "answer": "原报告结论"}]})
        self.assertEqual(reopened.session_history(session_id, limit=1, offset=1)[0]["id"], initial["id"])
        self.assertEqual(len(reopened.sessions(symbol="601398")), 2)

    def test_expiration_retry_and_point_in_time_context(self):
        first = self.store.enqueue(self.data, self.config)
        self.complete(first, "晚一天的结果")
        sid = first["sessionId"]
        earlier = dict(self.data, date="2026-12-01")
        second = self.store.enqueue(earlier, {}, session_id=sid)
        self.assertEqual(self.store.session_context(second["id"])["runs"], [])
        claim = self.store.claim()
        self.assertEqual(self.store.session(sid)["status"], "running")
        with self.store._write() as conn:
            conn.execute(update(tasks).where(tasks.c.id == claim["id"]).values(expires=0))
        reopened = self.open_store()
        self.assertEqual(reopened.session(sid)["status"], "failed")
        retry = reopened.enqueue(earlier, {}, "retry", second["id"])
        self.assertEqual((retry["sessionId"], retry["rootId"], retry["runNumber"]), (sid, second["id"], 3))
        with self.assertRaises(HTTPException):
            reopened.enqueue(earlier, {}, "other-retry", second["id"])
        self.complete(retry, "截至较早日期的结果")
        old_retry = reopened.enqueue(earlier, {}, "historical-retry", second["id"])
        self.assertEqual(reopened.session_context(old_retry["id"])["runs"], [])
        reopened.cancel(old_retry["id"])
        self.assertEqual(reopened.session(sid)["lastRunStatus"], "cancelled")

    def test_legacy_retry_tree_migrates_once_with_its_actual_inputs(self):
        with self.store._write() as conn:
            for job, parent in (("old", None), ("child", "old"), ("grandchild", "child")):
                conn.execute(insert(tasks).values(id=job, retry_of=parent, root_id="old", input=self.data,
                             created_at="2026-12-01T10:00:00Z", status="failed"))
        reopened = self.open_store()
        sid = reopened.task("old")["sessionId"]
        self.assertEqual([job["id"] for job in reopened.session_history(sid)], ["grandchild", "child", "old"])
        self.assertEqual(self.open_store().session(sid)["runCount"], 3)
        self.assertIsNone(reopened.session("missing"))
        with self.assertRaises(HTTPException) as missing:
            reopened.session_history("missing")
        self.assertEqual(missing.exception.status_code, 404)
