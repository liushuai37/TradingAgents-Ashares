"""Manual research, follow-up and retry across a correction to the final exchange session."""
from datetime import date, datetime, timezone
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from market_research import data
from server import framework_instances
from server.tests import test_console as console_tests


class ManualTurtleObservationsTest(unittest.TestCase):
    stock = "601398.SH"
    day = "2025-09-05"

    def publish(self, root, name, source, minute, *, closed=False, price=12):
        tables = {"trade_cal": [], "daily": [], "adj_factor": [], "suspend_d": []}
        for day, closing in (("20250904", 10), ("20250905", price)):
            opened = day == "20250904" or not closed
            tables["trade_cal"].append({"exchange": "SSE", "cal_date": day, "is_open": int(opened)})
            if opened:
                row = {"ts_code": self.stock, "trade_date": day}
                tables["daily"].append({**row, "open": closing, "high": closing, "low": closing,
                                        "close": closing, "vol": 100})
                tables["adj_factor"].append({**row, "adj_factor": 1})
        path = root / name / "snapshot.json"
        result = data.write_snapshot(path, self.stock, date(2025, 9, 4), date.fromisoformat(self.day), source, tables)
        packet = json.loads(path.read_bytes())
        packet["retrieved_at"] = datetime(2025, 9, 5, 7, 0, tzinfo=timezone.utc).isoformat()
        packet["research_published_at"] = datetime(2025, 9, 5, 7, minute, tzinfo=timezone.utc).isoformat()
        path.write_text(json.dumps(packet), encoding="utf-8")
        return result.metadata["data_version"]

    def test_new_submission_followup_retry_and_explicit_replay(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, RESEARCH_MARKET_EXPERIMENT_DIR=str(root),
                                     RESEARCH_EMBEDDED_WORKER="0", MARKET_DATA_URL="http://127.0.0.1:1"))
        original = self.publish(root, "first", "test-daily", 1)
        corrected = self.publish(root, "closed-friday", "test-daily", 4, closed=True)
        self.publish(root, "other-provider", "test-other", 5, price=30)
        console = console_tests.ConsoleTest()
        self.addCleanup(console.doCleanups)
        console.setUp()
        console.url = console.url.removesuffix("/tasks")
        states = console.request(f"/frameworks/turtle/states?symbol={self.stock}")["states"]
        state = next(s for s in states if s["variant"] == "20-10" and s["dataVersion"] == original)
        selected = console.request(f"/framework-instances/{self.stock}", {
            "frameworkId": "turtle", "samplingPeriod": "1d", "stateId": state["stateId"]})
        ident = selected["instanceId"]
        inputs = {"symbol": self.stock, "mode": "offline", "date": self.day,
                  "frameworkInstanceIds": [ident], "question": "复核海龟日线观察"}

        def run_path(job):
            return f"/sessions/{job['sessionId']}/runs/{job['id']}"

        def capture(job):
            base = run_path(job)
            header, = console.request(base + "/frameworks")["frameworks"]
            body = console.request(base + "/frameworks/" + ident)
            self.assertEqual((body["dataVersion"], body["asOf"]), (header["dataVersion"], header["asOf"]))
            return header

        with patch.object(framework_instances, "datetime", wraps=datetime) as clock:
            clock.now.return_value = datetime(2025, 9, 5, 7, 2, tzinfo=timezone.utc)
            first = console.request("/tasks", inputs, {"Idempotency-Key": "initial"})
            first_header = capture(first)
            self.assertEqual((first_header["dataVersion"], first_header["asOf"]), (original, self.day))
            console.request(f"/tasks/{first['id']}/cancel", {})

            clock.now.return_value = datetime(2025, 9, 5, 7, 6, tzinfo=timezone.utc)
            self.assertEqual(console.request("/tasks", inputs, {"Idempotency-Key": "initial"})["id"], first["id"])
            followup = console.request(f"/sessions/{first['sessionId']}/runs",
                                       {"date": self.day, "question": "查阅订正后的最近交易日"})
            fresh = console.request("/tasks", inputs)
            for job in (followup, fresh):
                header = capture(job)
                self.assertEqual((header["instanceId"], header["dataVersion"], header["asOf"],
                                  header["summary"]["rawClose"]), (ident, corrected, "2025-09-04", 10))
                material_ids = {r["id"] for r in console.request(run_path(job) + "/materials")["materials"]}
                self.assertIn("skill.turtle-trading", material_ids)
            console.request(f"/tasks/{followup['id']}/cancel", {})
            retry = console.request(f"/tasks/{first['id']}/retry", {})
            self.assertEqual(capture(retry), first_header)
            self.assertEqual(capture(first), first_header)
        replay = console.request(f"/frameworks/turtle/states/{state['stateId']}/replay?asOf={self.day}")
        self.assertEqual((replay["dataVersion"], replay["summary"]["rawClose"]), (original, 12))
