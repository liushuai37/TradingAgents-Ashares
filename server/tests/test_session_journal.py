import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import delete, update

from server.store import Store, run_checkpoints


class SessionJournalTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.url = "sqlite:///" + (Path(directory.name) / "journal.sqlite").as_posix()
        self.store = self.open()
        self.data = {"mode": "offline", "symbol": "601398.SH", "date": "2026-12-02", "question": "首轮问题"}
        self.config = {"engineVersion": "v1", "workflow": {"id": "chanlun", "version": "v2"}}

    def open(self):
        store = Store(self.url)
        self.addCleanup(store.db.dispose)
        return store

    def run_with_events(self, session_id=None, question="首轮问题", day="2026-12-02"):
        job = self.store.enqueue(dict(self.data, date=day, question=question), self.config, session_id=session_id)
        lease = self.store.claim()["lease"]
        for seq, event in [(0, {"type": "tool.called", "call": "a", "args": {"symbol": "601398.SH"}}),
                           (2, {"type": "tool.completed", "call": "a", "evidence": "e1", "source": "本地样本"}),
                           (3, {"type": "model.text.delta", "text": "核对中"})]:
            self.store.event(job["id"], lease, {"seq": seq, "event": event})
        return job, lease

    def finish(self, job, lease, text, report=None):
        report = {"parts": [{"kind": "paragraph", "runs": [{"text": text}]}]} if report is None else report
        self.assertTrue(self.store.finish(job["id"], lease, report=report,
                        final_event={"seq": 5, "event": {"type": "turn.completed", "answer": text}}))
        return report

    def test_live_journal_and_closed_checkpoint_survive_restart(self):
        job, lease = self.run_with_events()
        sid, run = job["sessionId"], job["id"]
        first = self.store.run_journal(sid, run, limit=2)
        self.assertEqual((first["status"], first["question"], first["nextAfter"]), ("running", "首轮问题", 2))
        self.assertEqual([e["seq"] for e in first["events"]], [0, 2])
        self.assertEqual(self.store.run_checkpoint(sid, run)["status"], "missing")
        report = self.finish(job, lease, "已核对" * 1000)
        store = self.open()
        second = store.run_journal(sid, run, after=2)
        self.assertEqual(([e["seq"] for e in second["events"]], second["nextAfter"]), ([3, 5], None))
        saved = store.run_checkpoint(sid, run)
        data = saved["checkpoint"]
        self.assertEqual((saved["status"], saved["formatVersion"]), ("ready", 1))
        self.assertEqual(data["eventRange"], {"first": 0, "last": 5, "count": 4})
        self.assertEqual(data["references"]["tools"], [{"seq": 2, "call": "a", "evidence": "e1", "source": "本地样本"}])
        self.assertEqual(data["versions"], {"engine": "v1", "workflow": "chanlun", "workflowVersion": "v2"})
        self.assertEqual(len(data["summary"]["answer"]), 2000)
        self.assertEqual(store.report(run), report)
        follow = store.enqueue(self.data, self.config, session_id=sid)
        with patch.object(store, "_raw_answer", side_effect=AssertionError("healthy checkpoint bypassed")):
            self.assertEqual(store.session_context(follow["id"])["runs"], [data["summary"]])
        for read in (store.run_checkpoint, store.run_journal):
            with self.assertRaises(HTTPException) as missing:
                read("different-session", run)
            self.assertEqual(missing.exception.status_code, 404)

    def test_mixed_checkpoints_recover_originals_and_filter_future(self):
        first, lease = self.run_with_events(day="2026-12-01")
        sid = first["sessionId"]
        self.finish(first, lease, "旧版报告")
        with self.store._write() as conn:
            conn.execute(delete(run_checkpoints).where(run_checkpoints.c.task == first["id"]))
        corrupt, lease = self.run_with_events(sid, "损坏检查点", "2026-12-01")
        self.finish(corrupt, lease, "校验前原回复")
        with self.store._write() as conn:
            conn.execute(update(run_checkpoints).where(run_checkpoints.c.task == corrupt["id"]).values(payload="{"))
        failed, lease = self.run_with_events(sid, "压缩失败", "2026-12-01")
        with patch("server.store.build_checkpoint", side_effect=RuntimeError("故障注入")):
            self.finish(failed, lease, "来自终态事件的回答", report={"parts": []})
        later, lease = self.run_with_events(sid, "日期晚于观察日")
        self.finish(later, lease, "未来的回答")
        store = self.open()
        self.assertEqual([store.run_checkpoint(sid, job["id"])["status"] for job in (first, corrupt, failed)],
                         ["missing", "invalid", "failed"])
        follow = store.enqueue(dict(self.data, date="2026-12-01"), self.config, session_id=sid)
        context = store.session_context(follow["id"])
        self.assertEqual([old["answer"] for old in context["runs"]], ["旧版报告", "校验前原回复", "来自终态事件的回答"])
        self.assertEqual(store.run_journal(sid, failed["id"])["events"][-1]["event"]["answer"], "来自终态事件的回答")
