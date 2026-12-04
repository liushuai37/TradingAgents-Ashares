import logging
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from sqlalchemy.exc import StatementError

from server.log_capture import capture_logging
from server.runtime_logs import RuntimeLogs


class PrintedLogTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "logs.sqlite3"
        self.journal = RuntimeLogs(self.path)

    def rows(self):
        return RuntimeLogs(self.path).search(kind="output")["logs"]

    def test_normal_logging_preserves_arguments_names_and_levels_across_restarts(self):
        logger = logging.getLogger("server.test.diagnostics")
        with patch.dict(os.environ, RESEARCH_LOG_LEVEL="DEBUG"):
            for step, level in enumerate((logging.DEBUG, logging.INFO, logging.WARNING, logging.CRITICAL)):
                with capture_logging(self.journal):
                    logger.log(level, "第 %s 次环境检查", step)
        self.assertEqual([(row["logger"], row["level"], row["message"]) for row in self.rows()], [
            (logger.name, level, f"第 {i} 次环境检查")
            for i, level in reversed(list(enumerate(("DEBUG", "INFO", "WARNING", "CRITICAL"))))
        ])

    def test_exception_retains_frame_and_type_without_source_or_sql_parameters(self):
        with capture_logging(self.journal):
            try:
                raise StatementError("failed", "SELECT hidden_sql", {"value": "private_question"}, Exception("provider_answer"))
            except StatementError:
                logging.getLogger("server.worker").exception("处理作业 %s 失败", 7)
        row, = self.rows()
        self.assertEqual((row["source"], row["message"]), ("worker", "处理作业 7 失败"))
        self.assertIn("StatementError", row["traceback"])
        self.assertIn("test_log_capture.py", row["traceback"])
        self.assertNotIn("provider_answer", row["traceback"])
        self.assertNotIn("private_question", row["traceback"])
        self.assertNotIn("hidden_sql", row["traceback"])

    def test_uvicorn_error_captured_once_for_both_propagation_configurations(self):
        uvicorn = logging.getLogger("uvicorn")
        for propagate in (False, True):
            with patch.object(uvicorn, "propagate", propagate), capture_logging(self.journal):
                logging.getLogger("uvicorn.error").warning("HTTP transport closed")
                logging.getLogger("uvicorn.access").warning("GET /?private=url")
                logging.getLogger("sqlalchemy.engine.Engine").warning("private SQL")
        self.assertEqual([row["message"] for row in self.rows()], ["HTTP transport closed"] * 2)

    def test_capture_failure_does_not_break_logging_and_handlers_are_restored(self):
        failed = Mock()
        failed.redact.side_effect = lambda text, **_: text
        failed.emit_log.side_effect = OSError("unavailable log disk")
        root = logging.getLogger()
        project = logging.getLogger("server")
        old_handlers, old_level = root.handlers[:], project.level
        with capture_logging(failed):
            logging.getLogger("server.example").error("example")
        self.assertEqual(root.handlers, old_handlers)
        self.assertEqual(project.level, old_level)
        self.assertTrue(failed.emit_log.called)
