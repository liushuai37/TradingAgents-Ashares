import io
import json
import os
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import Mock, patch

from sqlalchemy.exc import SQLAlchemyError

from server.log_capture import capture_logging
from server.store import Store
from server.runtime_logs import RuntimeLogs, resolve_log_path
from server.worker import Workers, main


class WorkerLoggingTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.store = Store("sqlite:///" + (Path(directory.name) / "tasks.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.logs = Mock()
        self.logs.redact.side_effect = lambda text, **_: text
        self.enterContext(capture_logging(self.logs))
        with patch.object(Workers, "_poll"):
            self.workers = Workers(self.store, logs=self.logs)
        self.addCleanup(self.workers.close)
        self.store.enqueue({"mode": "offline", "question": "PRIVATE QUESTION"}, {})
        self.job = self.store.claim()

    def run_frames(self, frames, during_run=None):
        @contextmanager
        def child(_job):
            if during_run:
                during_run()
            raw_frames = b"".join(json.dumps(frame).encode() + b"\n" for frame in frames)
            yield Mock(stdout=io.BytesIO(raw_frames), wait=Mock(return_value=0))

        with patch.object(self.workers, "_child", child):
            self.workers._run(self.job)

    def assert_task_logs(self, level, message):
        calls = self.logs.emit_log.call_args_list
        self.assertEqual([call.args for call in calls],
                         [("INFO", "worker", "server.worker", "研究任务已领取，开始执行"),
                          (level, "worker", "server.worker", message)])
        self.assertTrue(all(call.kwargs.get("task_id") == self.job["id"] for call in calls))
        self.assertNotIn("PRIVATE", str(calls))

    def test_committed_report_has_one_terminal_record_without_report_or_event_content(self):
        self.run_frames([{"event": {"seq": 0, "event": {"type": "notice", "text": "PRIVATE NOTICE"}}},
                         {"report": {"text": "PRIVATE REPORT"}}])
        self.assertEqual(self.store.task(self.job["id"])["status"], "succeeded")
        self.assert_task_logs("INFO", "研究任务已完成")

    def test_racing_cancel_is_recorded_as_cancelled_even_when_runner_returns_a_report(self):
        self.run_frames([{"report": {"text": "PRIVATE REPORT"}}], lambda: self.store.cancel(self.job["id"]))
        self.assertEqual(self.store.task(self.job["id"])["status"], "cancelled")
        self.assert_task_logs("INFO", "研究任务已取消")

    def test_rejected_lease_cannot_emit_a_second_success(self):
        self.run_frames([{"report": {}}], lambda: self.store.finish(self.job["id"], self.job["lease"], report={}))
        self.assert_task_logs("WARNING", "研究任务租约已失效，本次结果未写入")

    def test_failed_turn_has_closed_reason_without_model_error_or_question(self):
        self.run_frames([{"event": {"seq": 0, "event": {"type": "turn.failed", "error": {
            "kind": "auth", "message": "PRIVATE CREDENTIAL"}}}}, {"error": "PRIVATE PROVIDER RESPONSE"}])
        self.assertEqual(self.store.task(self.job["id"])["status"], "failed")
        self.assert_task_logs("ERROR", "研究任务失败：模型认证失败")

    def test_failed_journal_cannot_prevent_execution_or_commit(self):
        self.logs.emit_log.side_effect = OSError("PRIVATE PATH")
        self.run_frames([{"report": {}}])
        self.assertEqual(self.store.task(self.job["id"])["status"], "succeeded")

    def test_failed_database_commit_is_reported_as_a_write_failure(self):
        with patch.object(self.store, "finish_status", side_effect=SQLAlchemyError("PRIVATE SQL")), \
                self.assertRaises(SQLAlchemyError):
            self.run_frames([{"report": {}}])
        self.assertEqual(self.store.task(self.job["id"])["status"], "running")
        self.assert_task_logs("ERROR", "研究任务终态写入失败")

    def test_one_warning_and_recovery_per_poll_outage(self):
        with patch.object(self.store, "claim", side_effect=[
            SQLAlchemyError("PRIVATE SQL"), SQLAlchemyError("PRIVATE URL"), None,
        ]), patch.object(self.workers.closing, "is_set", side_effect=[False, False, False, True]), \
                patch("server.worker.POLL_SECONDS", 0):
            self.workers._poll()
        self.assertEqual([call.args for call in self.logs.emit_log.call_args_list], [
            ("WARNING", "worker", "server.worker", "研究任务队列查询失败，稍后重试"),
            ("INFO", "worker", "server.worker", "研究任务队列查询已恢复"),
        ])


class StandaloneLoggingTest(unittest.TestCase):
    def test_standalone_start_and_stop_are_visible_in_shared_journal(self):
        with tempfile.TemporaryDirectory() as directory:
            url = "sqlite:///" + (Path(directory) / "tasks.db").as_posix()
            with patch.dict(os.environ, RESEARCH_DATABASE_URL=url, RESEARCH_LOG_PATH=""), \
                    patch("server.worker.signal.signal", side_effect=lambda sig, handler: handler()):
                main()
                logs = RuntimeLogs(resolve_log_path(url)).search(source="worker")["logs"]
            self.assertEqual([row["message"] for row in logs], ["独立研究执行器已停止", "独立研究执行器已启动"])
