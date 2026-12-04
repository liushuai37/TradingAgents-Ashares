import os
import subprocess
import sys
import tempfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import update

from server.store import Store, tasks
from server.worker import Workers, database_url, main, worker_command


class LocalDatabaseConfigTest(unittest.TestCase):
    def test_api_and_worker_resolve_the_project_database_and_allow_an_explicit_override(self):
        with tempfile.TemporaryDirectory() as folder, patch("server.worker.ROOT", Path(folder)), patch.dict(os.environ):
            os.environ.pop("RESEARCH_DATABASE_URL", None)
            directory = Path(folder) / ".research"
            self.assertEqual(database_url(), f"sqlite:///{(directory / 'console.sqlite3').as_posix()}")
            config = directory / "database-url"
            cloud = "postgresql+psycopg://research@localhost:15432/research"
            config.write_text(cloud + "\n", encoding="utf-8")
            self.assertEqual(database_url(), cloud)
            config.write_text("\n", encoding="utf-8")
            with self.assertRaises(ValueError):
                database_url()
            os.environ["RESEARCH_DATABASE_URL"] = "sqlite:///:memory:"
            self.assertEqual(database_url(), "sqlite:///:memory:")


class DurableTasksTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.url = "sqlite:///" + (Path(directory.name) / "tasks.db").as_posix()
        self.store = Store(self.url)
        self.addCleanup(self.store.db.dispose)
        self.data = {"symbol": "600519.SH", "mode": "offline", "question": "test", "date": "2026-09-30"}

    def wait_for(self, predicate):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.05)
        self.fail("background task did not make progress")

    def enqueue(self, key=None):
        return self.store.enqueue(self.data, {"depth": "standard"}, key)

    def test_duplicate_submissions_and_filtered_history(self):
        with ThreadPoolExecutor(4) as pool:
            ids = list(pool.map(lambda _: self.enqueue("same-key")["id"], range(8)))
        self.assertEqual(len(set(ids)), 1)
        with self.assertRaises(HTTPException) as conflict:
            self.store.enqueue(dict(self.data, question="another"), {}, "same-key")
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertEqual(self.store.history(10, 0, "queued", "600519")[0]["id"], ids[0])
        self.assertEqual(self.store.cancel(ids[0])["status"], "cancelled")
        self.assertFalse(self.store.history(10, 0, "queued", "600519.SH"))
        self.assertIsNone(self.store.claim())
        child = self.store.enqueue(self.data, {"depth": "standard"}, "retry-key", ids[0])
        self.assertEqual((child["rootId"], child["retryOf"]), (ids[0], ids[0]))
        self.assertEqual(self.store.task(ids[0])["retryIds"], [child["id"]])

    def test_concurrent_claims_owner_fencing_and_cancel_race(self):
        for _ in range(4):
            self.enqueue()
        with ThreadPoolExecutor(4) as pool:
            claims = [c for c in pool.map(lambda _: self.store.claim(), range(4)) if c]
        self.assertEqual(len({c["id"] for c in claims}), 2)
        job = claims[0]
        other = Store(self.url)
        self.addCleanup(other.db.dispose)
        self.assertEqual(other.task(job["id"])["status"], "running")
        self.assertFalse(other.finish(job["id"], "wrong", report={"title":"stale"}))
        self.assertEqual(other.cancel(job["id"])["status"], "cancelling")
        self.assertTrue(self.store.finish(job["id"], job["lease"], report={"title": "late"}))
        self.assertEqual(other.task(job["id"])["status"], "cancelled")
        self.assertIsNone(other.report(job["id"]))
        abandoned = claims[1]
        with other.db.begin() as conn:
            conn.execute(update(tasks).where(tasks.c.id == abandoned["id"]).values(expires=0))
        self.assertFalse(self.store.finish(abandoned["id"], abandoned["lease"], report={"late": True}))
        self.assertIsNotNone(self.store.claim())
        self.assertEqual(other.task(abandoned["id"])["status"], "failed")

    def test_engine_cancellation_persists_its_actual_terminal_event(self):
        job = self.enqueue()
        claim = self.store.claim()
        event = {"event": {"type": "turn.cancelled"}, "seq": 0}
        self.assertTrue(self.store.finish(job["id"], claim["lease"], error="cancelled", final_event=event))
        self.assertEqual(self.store.task(job["id"])["status"], "cancelled")
        self.assertEqual(self.store.since(job["id"], -1), [event])
        self.assertIsNone(self.store.report(job["id"]))

    def test_lease_boundary_rejects_late_updates_and_reports(self):
        self.enqueue()
        self.enqueue()
        with patch.object(Store, "_now", return_value=100):
            first, second = self.store.claim(), self.store.claim()
        first_lease, second_lease = first["lease"], second["lease"]
        with patch.object(Store, "_now", return_value=119):
            self.assertEqual(self.store.heartbeat(first["id"], first_lease), "running")
        envelope = {"event": {"type": "turn.started"}, "seq": 0}
        with patch.object(Store, "_now", return_value=120):
            self.assertIsNone(self.store.heartbeat(second["id"], second_lease))
            self.assertFalse(self.store.event(second["id"], second_lease, envelope))
            self.assertFalse(self.store.finish(second["id"], second_lease, report={}))
            self.assertTrue(self.store.event(first["id"], first_lease, envelope))
            self.store.reap_expired()
            self.assertEqual(self.store.task(first["id"])["status"], "running")
            self.assertEqual(self.store.task(second["id"])["status"], "failed")

    def test_standalone_process_publishes_heartbeat_and_responds_to_shutdown(self):
        with tempfile.TemporaryDirectory() as directory:
            heartbeat = Path(directory) / "heartbeat"
            handlers = {}
            with patch.dict(os.environ, RESEARCH_DATABASE_URL=self.url, RESEARCH_WORKER_HEARTBEAT_FILE=str(heartbeat)), \
                    patch("server.worker.signal.signal", side_effect=handlers.__setitem__):
                thread = Thread(target=main)
                thread.start()
                try:
                    self.wait_for(heartbeat.exists)
                finally:
                    next(iter(handlers.values()))()
                    thread.join(10)
                self.assertFalse(thread.is_alive())
                self.assertGreater(heartbeat.stat().st_mtime, 0)

    def test_running_cancel_reaps_a_real_bun_child_before_terminal_status(self):
        real_popen = subprocess.Popen
        processes = []
        def launch(*args, **kwargs):
            child = real_popen(*args, **kwargs)
            processes.append(child)
            return child

        runtime = worker_command()[0]
        js = 'console.log(JSON.stringify({event:{seq:0,event:{type:"session.started"}}}));setInterval(()=>{},1000)'
        with patch("server.worker.subprocess.Popen", side_effect=launch):
            workers = Workers(self.store, lambda: [runtime, "--no-env-file", "-e", js])
            try:
                job = self.enqueue()
                self.wait_for(lambda: self.store.since(job["id"], -1))
                self.assertIsNone(processes[0].poll())
                self.assertEqual(self.store.cancel(job["id"])["status"], "cancelling")
                self.wait_for(lambda: self.store.task(job["id"])["status"] == "cancelled")
                self.assertIsNotNone(processes[0].poll())
            finally:
                workers.close()

    def test_killed_supervisor_closes_blocked_model_connection(self):
        # A real worker is in a pending HTTP model request when its Python supervisor is killed.
        requested, disconnected = Event(), Event()

        class LocalModel(BaseHTTPRequestHandler):
            def do_GET(self):
                body = b'{"data":[{"id":"local-test","max_model_len":64000}]}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                self.rfile.read(int(self.headers.get("content-length", 0)))
                requested.set()
                self.connection.settimeout(12)
                try:
                    if not self.connection.recv(1):
                        disconnected.set()
                except ConnectionResetError:
                    disconnected.set()

            def log_message(self, *_):
                pass

        with ThreadingHTTPServer(("127.0.0.1", 0), LocalModel) as model:
            thread = Thread(target=model.serve_forever)
            thread.start()
            try:
                route = f"http://127.0.0.1:{model.server_port}"
                os_keys = ("PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "LOCALAPPDATA")
                env = {k: os.environ[k] for k in os_keys if k in os.environ}
                env.update(TRADINGAGENTS_BASE_URL=route + "/v1", TRADINGAGENTS_MODEL="local-test",
                           TRADINGAGENTS_HOME=str(Path(self.store.db.url.database).parent),
                           TUSHARE_BASE_URL=route, TUSHARE_TOKEN="test", RESEARCH_DATABASE_URL=self.url)
                # Force --no-env-file, as this isolated gateway needs no local live credentials.
                program = ("from server.worker import *; "
                           "runtime, script = worker_command(); "
                           "w = Workers(Store(database_url()), lambda: [runtime, '--no-env-file', script]); "
                           "Event().wait()")
                task = self.store.enqueue(dict(self.data, mode="tushare"), None)
                supervisor = subprocess.Popen([sys.executable, "-c", program], env=env,
                                              stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
                try:
                    self.assertTrue(requested.wait(12), self.store.task(task["id"])["error"])
                    supervisor.kill()
                    supervisor.wait(timeout=5)
                    self.assertTrue(disconnected.wait(6), "orphaned Bun process kept the model connection open")
                finally:
                    if supervisor.poll() is None:
                        supervisor.kill()
                        supervisor.wait(timeout=5)
                # The model may already have charged the request: explicit retries only.
                with self.store.db.begin() as conn:
                    conn.execute(update(tasks).where(tasks.c.id == task["id"]).values(expires=0))
                self.store.reap_expired()
                self.assertEqual(self.store.task(task["id"])["status"], "failed")
                self.assertIsNone(self.store.claim())
            finally:
                model.shutdown()
                thread.join()

    def test_crashed_child_never_publishes_a_success_event_without_its_report(self):
        runtime = worker_command()[0]
        for outcome, error_frame, expected in (("turn.completed", "", []),
                                               ("turn.failed", 'console.log(JSON.stringify({error:"model unavailable"}));',
                                                ["turn.failed"])):
            with self.subTest(outcome=outcome):
                js = ('await new Promise(resolve => process.stdin.once("data",resolve));'
                      f'console.log(JSON.stringify({{event:{{seq:0,event:{{type:"{outcome}"}}}}}}));'
                      + error_frame + 'process.exit(1)')
                workers = Workers(self.store, lambda: [runtime, "--no-env-file", "-e", js])
                try:
                    job = self.enqueue()
                    self.wait_for(lambda: self.store.task(job["id"])["status"] == "failed")
                finally:
                    workers.close()
                self.assertEqual([e["event"]["type"] for e in self.store.since(job["id"], -1)], expected, self.store.task(job["id"])["error"])
                self.assertIsNone(self.store.report(job["id"]))
