"""Local service log retention, isolation and query contract."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
import os
import sqlite3
from sys import float_info
import unittest
from unittest.mock import patch

from sqlalchemy.engine import URL

from server import runtime_logs as runtime
from server.runtime_logs import RuntimeLogs, RuntimeLogUnavailable, resolve_log_path


TASK_ID = "f389edd9-2de2-4749-a45b-0f5b240c7d23"
COMPLETE = "API 请求完成"
ROUTE = "/api/research/tasks/{task_id}"


class RuntimeLogsTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.path = Path(temporary.name) / "service" / "nested" / "service-logs.sqlite3"
        self.logs = RuntimeLogs(self.path)

    def test_new_database_is_empty_and_a_second_instance_can_read_committed_rows(self):
        self.assertEqual(self.logs.search(), {"logs": [], "nextCursor": None})
        self.assertTrue(self.logs.record("INFO", "api", COMPLETE, task_id=TASK_ID,
                                        method="get", route=ROUTE, status=200, duration_ms=1.25))
        entry = RuntimeLogs(self.path).search()["logs"][0]
        self.assertEqual(datetime.fromisoformat(entry.pop("timestamp")).utcoffset(), timedelta(0))
        self.assertEqual(entry, {"id": 1, "level": "INFO", "source": "api", "message": COMPLETE,
                                 "taskId": TASK_ID, "method": "GET", "route": ROUTE,
                                 "status": 200, "durationMs": 1.25})
        self.assertTrue(self.logs.record("INFO", "service", "Web 服务已启动"))
        self.assertEqual(set(self.logs.search()["logs"][0]), {"id", "level", "source", "timestamp", "message"})

    def test_literal_keyword_and_combined_filters_honor_inclusive_offset_times(self):
        self.logs.record("INFO", "api", COMPLETE, route="/api/a_b", method="GET")
        self.logs.record("WARNING", "api", "API 请求未成功", task_id=TASK_ID)
        self.logs.record("ERROR", "service", "研究数据库连接失败")
        target = self.logs.search(query=TASK_ID.upper())["logs"][0]
        local_time = datetime.fromisoformat(target["timestamp"]).astimezone(timezone(timedelta(hours=8)))
        result = self.logs.search(since=local_time, until=local_time.isoformat(), level="WARNING",
                                  source="api", query="未成功")
        self.assertEqual(result["logs"], [target])
        self.assertEqual(len(self.logs.search(query="_")["logs"]), 1)
        for text in ("%", "' OR 1=1 --"):
            self.assertEqual(self.logs.search(query=text)["logs"], [])
        self.assertEqual(self.logs.search(source="service", query="未成功")["logs"], [])

    def test_cursor_pages_are_stable_across_later_writes(self):
        for _ in range(5):
            self.logs.record("INFO", "api", COMPLETE)
        self.assertEqual(len(self.logs.search(limit=0)["logs"]), 1)
        page = self.logs.search(limit=3)
        self.assertEqual([i["id"] for i in page["logs"]], [5, 4, 3])
        self.assertEqual(page["nextCursor"], 3)
        self.logs.record("INFO", "api", COMPLETE)
        last = self.logs.search(before=page["nextCursor"], limit=2)
        self.assertEqual([i["id"] for i in last["logs"]], [2, 1])
        self.assertIsNone(last["nextCursor"])

    def test_old_entries_expire_even_while_idle_and_cleanup_also_bounds_physical_rows(self):
        today = datetime.now(timezone.utc)
        def record_at(stamp):
            with patch.object(runtime, "_now", return_value=stamp):
                self.assertTrue(self.logs.record("INFO", "api", COMPLETE))

        record_at(today - timedelta(days=15))
        self.assertEqual(self.logs.search()["logs"], [])
        with patch.object(runtime, "MAX_LOGS", 3):
            for days in (14, 2, 1, 0):
                record_at(today - timedelta(days=days))
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT id FROM runtime_logs ORDER BY id").fetchall(), [(3,), (4,), (5,)])

    def test_independent_writers_can_start_at_the_same_time(self):
        def write(index):
            return RuntimeLogs(self.path).record("INFO", "api", COMPLETE, duration_ms=index)
        with ThreadPoolExecutor(max_workers=8) as pool:
            self.assertTrue(all(pool.map(write, range(48))))
        rows = self.logs.search()["logs"]
        self.assertEqual(sorted(row["durationMs"] for row in rows), list(range(48)))

    def test_range_boundaries_for_http_fields(self):
        route = "/api/" + "a" * 251
        self.logs.record("INFO", "api", COMPLETE, status=100, duration_ms=0, route=route)
        self.logs.record("ERROR", "api", "API 请求发生错误", status=599, duration_ms=float_info.max, route=route + "a")
        error, info = self.logs.search()["logs"]
        self.assertEqual((info["status"], info["durationMs"], info["route"]), (100, 0, route))
        self.assertEqual((error["status"], error["durationMs"]), (599, float_info.max))
        self.assertNotIn("route", error)

    def test_only_approved_messages_and_safe_structured_fields_reach_disk(self):
        secret = "private-contact-data-or-key"
        self.assertFalse(self.logs.record("ERROR", "api", secret))
        self.assertFalse(self.logs.record(secret, "api", COMPLETE))
        self.assertFalse(self.logs.record("INFO", secret, COMPLETE))
        self.logs.record("INFO", "api", COMPLETE, task_id=secret, method=secret,
                         route=f"/api/search?q={secret}", status=999, duration_ms=float("inf"))
        row = self.logs.search()["logs"][0]
        self.assertEqual(set(row), {"id", "level", "source", "message", "timestamp"})
        self.assertEqual(self.logs.search(query=secret)["logs"], [])
        self.assertNotIn(secret.encode(), self.path.read_bytes())

    def test_read_failure_reports_unavailability_but_failed_logging_is_nonfatal(self):
        blocked = self.path.parents[2] / "not-a-directory"
        blocked.write_text("file")
        logs = RuntimeLogs(blocked / "logs.sqlite3")
        self.assertFalse(logs.record("ERROR", "service", "研究数据库连接失败"))
        with self.assertRaises(RuntimeLogUnavailable):
            logs.search()

    def test_log_path_honors_override_and_database_location_and_isolates_memory(self):
        directory = self.path.parent
        sql_url = URL.create("sqlite+pysqlite", database=str(directory / "research.db"))
        with patch.dict(os.environ, {"RESEARCH_LOG_PATH": ""}):
            self.assertEqual(resolve_log_path(sql_url), self.path)
            cloud = URL.create("postgresql+psycopg", host="example.invalid", database="research")
            self.assertEqual(resolve_log_path(cloud), Path(runtime.__file__).resolve().parents[1] /
                             ".research" / "service-logs.sqlite3")
            memory = RuntimeLogs(resolve_log_path("sqlite:///:memory:"))
            with ThreadPoolExecutor(1) as pool:
                self.assertTrue(pool.submit(memory.record, "INFO", "api", COMPLETE).result())
            self.assertEqual(len(memory.search()["logs"]), 1)
            self.assertEqual(RuntimeLogs(resolve_log_path("sqlite://")).search()["logs"], [])
        with patch.dict(os.environ, {"RESEARCH_LOG_PATH": str(directory / "custom.db")}):
            self.assertEqual(resolve_log_path(sql_url), directory / "custom.db")
