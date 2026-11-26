"""HTTP contract against a real local v1 worker, with a fresh database and no credentials."""
import json
import os
from pathlib import Path
import socket
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
import uvicorn
SAMPLE = dict(mode="offline", symbol="600519.SH", date="2026-11-20", question="汇总可用交易日的收盘价")


class ConsoleTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        env = patch.dict(os.environ, RESEARCH_DATABASE_URL=f"sqlite:///{Path(self.directory.name).as_posix()}/test.db",
                         TUSHARE_TOKEN="")
        env.start()
        self.addCleanup(env.stop)
        self.launch()

    def launch(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        self.url = f"http://127.0.0.1:{port}/api/research/tasks"
        self.server = uvicorn.Server(uvicorn.Config("server.api:app", log_level="warning"))
        self.thread = Thread(target=self.server.run, kwargs={"sockets": [sock]})
        self.thread.start()
        self.addCleanup(self.stop)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and self.thread.is_alive():
            try:
                self.request("/probe")
            except HTTPError as exc:
                if exc.code == 404:
                    return
                raise
            except URLError:
                time.sleep(0.05)
        self.fail("local console did not start")

    def stop(self):
        self.server.should_exit = True
        self.thread.join(timeout=10)
        self.assertFalse(self.thread.is_alive())

    def request(self, path, data=None, headers=None):
        req = Request(self.url + path, headers={"Content-Type": "application/json", **(headers or {})},
                      data=json.dumps(data).encode() if data is not None else None)
        with urlopen(req, timeout=30) as response:
            if response.headers.get_content_type() == "text/event-stream":
                frames = []
                for block in response.read().decode().strip().split("\n\n"):
                    fields = dict(line.split(": ", 1) for line in block.splitlines() if ": " in line)
                    if "event" in fields:
                        frames.append((fields["event"], json.loads(fields["data"])))
                return frames
            return json.load(response)

    def test_offline_events_report_resume_restart(self):
        task = self.request("", SAMPLE)
        path = "/" + task["id"]
        frames = self.request(path + "/events")
        self.assertEqual(frames[-1], ("terminal", {"status": "succeeded", "error": None}))
        events = [payload for kind, payload in frames if kind == "progress"]
        self.assertEqual([e["seq"] for e in events], sorted({e["seq"] for e in events}))
        self.assertIn("tool.completed", [e["event"]["type"] for e in events])
        self.assertEqual(events[-1]["event"]["type"], "turn.completed")
        report = self.request(path + "/report")
        self.assertEqual(report["model"], "offline-fixture")
        self.assertEqual(report["version"], "1.0.0")
        self.assertIn("Offline", report["sources"][0])
        self.assertTrue(any(part["kind"] == "table" for part in report["parts"]))
        self.stop()
        self.launch()
        self.assertEqual(self.request(path + "/report"), report)
        self.assertEqual(self.request(path + "/events", headers={"Last-Event-ID": str(events[2]["seq"])}),
                         frames[3:])

    def test_failed_tasks_and_invalid_input(self):
        for data in [dict(SAMPLE, date="2020-01-02"), dict(SAMPLE, mode="tushare")]:
            with self.subTest(mode=data["mode"]):
                path = "/" + self.request("", data)["id"]
                frames = self.request(path + "/events")
                self.assertEqual(frames[-1][1]["status"], "failed")
                self.assertTrue(self.request(path)["error"])
                with self.assertRaises(HTTPError) as caught:
                    self.request(path + "/report")
                self.assertEqual(caught.exception.code, 409)
        with self.assertRaises(HTTPError) as caught:
            self.request("", dict(SAMPLE, symbol="AAPL"))
        self.assertEqual(caught.exception.code, 422)
