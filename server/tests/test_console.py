"""HTTP contract against a real local v1 worker, with a fresh database and no credentials."""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
import multiprocessing
import os
from pathlib import Path
import socket
import sqlite3
import subprocess
import tempfile
from threading import Thread
import time
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import uvicorn
from fastapi import HTTPException
from server.api import run_data_cli, worker_command
from server.store import Store
from server.worker import main as worker_main
SAMPLE = dict(mode="offline", symbol="600519.SH", date="2026-11-20", question="汇总可用交易日的收盘价")


class DataLimitsTest(unittest.TestCase):
    def test_full_slots_and_worker_errors_have_bounded_http_responses(self):
        with patch("server.api.DATA_SLOTS") as slots, patch("server.api.subprocess.run") as run:
            slots.acquire.return_value = False
            with self.assertRaises(HTTPException) as busy:
                run_data_cli(["--list"])
            self.assertEqual(busy.exception.status_code, 429)
            run.assert_not_called()
            slots.release.assert_not_called()

            slots.acquire.return_value = True
            run.side_effect = subprocess.TimeoutExpired(["bun"], 40)
            with self.assertRaises(HTTPException) as timeout:
                run_data_cli(["--list"])
            self.assertEqual(timeout.exception.status_code, 504)
            run.side_effect = None
            run.return_value = subprocess.CompletedProcess(["bun"], 0, stdout=b"x" * (1024 * 1024 + 2))
            with self.assertRaises(HTTPException) as oversized:
                run_data_cli(["--list"])
            self.assertEqual(oversized.exception.status_code, 502)
            self.assertEqual(slots.release.call_count, 2)


class LegacyStoreTest(unittest.TestCase):
    def test_existing_reports_keep_their_observed_time_and_have_no_reconstructed_bars(self):
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "old.db"
            old = sqlite3.connect(database)
            try:
                old.executescript("""
                    CREATE TABLE research_tasks (
                        id VARCHAR(36) PRIMARY KEY, status VARCHAR(12), input JSON, error TEXT, report JSON
                    );
                    CREATE TABLE research_events (
                        task VARCHAR(36), seq INTEGER, envelope JSON, PRIMARY KEY(task, seq)
                    );
                """)
                old.executemany("INSERT INTO research_tasks VALUES (?, 'failed', '{}', 'error', null)",
                                [("before-first-event",), ("with-event",)])
                old.execute("INSERT INTO research_events VALUES ('with-event', 0, ?)",
                            (json.dumps({"ts": "2026-11-20T01:02:03.000Z"}),))
                old.commit()
            finally:
                old.close()
            store = Store(f"sqlite:///{database.as_posix()}")
            try:
                history = store.history(10, 0)
                self.assertEqual([(job["id"], job["createdAt"]) for job in history],
                                 [("with-event", "2026-11-20T01:02:03.000Z"), ("before-first-event", None)])
                self.assertEqual(store.evidence("with-event"), [])
            finally:
                store.db.dispose()


class ConsoleTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        env = patch.dict(os.environ, RESEARCH_DATABASE_URL=f"sqlite:///{Path(self.directory.name).as_posix()}/test.db",
                         TUSHARE_TOKEN="", RESEARCH_ROTATION_WATCH_ENABLED="0")
        env.start()
        self.addCleanup(env.stop)
        def isolated_command(*args):
            runtime, script = worker_command(*args)
            return [runtime, "--no-env-file", script]
        worker = patch("server.api.worker_command", isolated_command)
        worker.start()
        self.addCleanup(worker.stop)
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

    def test_daily_collection_proxies_selected_day_and_distinguishes_service_failure(self):
        day = "2026-12-02"
        report = {"tradeDate": day, "feedState": "disabled", "datasets": []}
        metrics = {"service": "market-data-service", "http": {"requests": 7}}
        calls = []

        class Market(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                calls.append((self.path, self.headers.get("Authorization")))
                if self.path.endswith(day) or self.path == "/v1/market/service-metrics":
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write(json.dumps(report if self.path.endswith(day) else metrics).encode())
                else:
                    self.send_error(503, "upstream unavailable")

        with HTTPServer(("127.0.0.1", 0), Market) as market:
            thread = Thread(target=market.serve_forever)
            thread.start()
            try:
                with patch.dict(os.environ, MARKET_DATA_URL=f"http://127.0.0.1:{market.server_port}",
                                MARKET_READ_TOKEN="mock-read-token"):
                    url = self.url.split("/api/")[0] + "/api/market-monitor/daily-collection?date="
                    with urlopen(url + day, timeout=5) as response:
                        self.assertEqual(json.load(response), report)
                        self.assertEqual(response.headers["Cache-Control"], "no-store")
                    self.assertEqual(calls, [("/v1/market/daily-collection?tradeDate=" + day,
                                              "Bearer mock-read-token")])
                    with self.assertRaises(HTTPError) as unavailable:
                        urlopen(url + "2026-12-03", timeout=5)
                    self.assertEqual(unavailable.exception.code, 503)
                    with self.assertRaises(HTTPError) as invalid:
                        urlopen(url + "bogus", timeout=5)
                    self.assertEqual(invalid.exception.code, 422)
                    self.assertEqual(len(calls), 2)
                    with urlopen(self.url.split("/api/")[0] + "/api/market-monitor/service-metrics", timeout=5) as response:
                        self.assertEqual(json.load(response), metrics)
                    self.assertEqual(calls[-1], ("/v1/market/service-metrics", "Bearer mock-read-token"))
            finally:
                market.shutdown()
                thread.join()

    def test_collection_progress_validates_and_forwards_each_page(self):
        origin = self.url.split("/api/")[0]
        path = origin + "/api/market-monitor/collection-progress"
        report = {"tradeDate": "2026-12-02", "dataset": "minute", "rows": []}
        with patch("server.market_collection._read_monitor", return_value=report) as read:
            with urlopen(path + "?dataset=minute&date=2026-12-02&symbol=601398.sh&offset=5&limit=0&result=failed") as response:
                self.assertEqual(json.load(response), report)
            self.assertEqual(read.call_args.args[0], "collection-progress")
            self.assertEqual(read.call_args.args[2], {"tradeDate": "2026-12-02", "dataset": "minute",
                                                    "symbol": "601398.SH", "offset": 5, "limit": 0, "result": "failed"})
            for query in ("dataset=invalid", "dataset=daily&limit=51", "dataset=minute&symbol=60%25"):
                with self.assertRaises(HTTPError) as invalid:
                    urlopen(path + "?" + query)
                self.assertEqual(invalid.exception.code, 422)
            self.assertEqual(read.call_count, 1)
            with self.assertRaises(HTTPError) as mismatch:
                urlopen(path + "?dataset=daily&date=2026-12-02")
            self.assertEqual(mismatch.exception.code, 503)

    def test_minute_receipts_retain_the_requested_knowledge_time_scope_and_slot(self):
        path = self.url.split("/api/")[0] + "/api/market-monitor/minute-receipts?"
        params = {"date": "2026-01-05", "symbol": "601398.sh", "minute": "09:32",
                  "knownAt": "2026-01-05T09:32:12.123456+08:00"}
        report = {"tradeDate": params["date"], "symbol": "601398.SH",
                  "knownAt": "2026-01-05T01:32:12.123456Z", "rows": [{"minute": "09:32"}]}
        with patch("server.market_collection._read_monitor", return_value=report) as read:
            with urlopen(path + urlencode(params), timeout=5) as response:
                self.assertEqual(json.load(response), report)
            self.assertEqual(read.call_args.args[0], "minute-receipts")
            self.assertEqual(read.call_args.args[2], {"tradeDate": params["date"], "knownAt": params["knownAt"],
                                                    "minute": "09:32", "symbol": "601398.SH"})
            for invalid in ({"minute": "12:00"}, {"symbol": "900001.SH"}, {"knownAt": "2026-01-04T10:00:00+08:00"}):
                with self.assertRaises(HTTPError) as error:
                    urlopen(path + urlencode(params | invalid), timeout=5)
                self.assertEqual(error.exception.code, 422)
            self.assertEqual(read.call_count, 1)
            for mismatch in ({"knownAt": "2026-01-05T01:32:13Z"}, {"symbol": "000001.SZ"},
                             {"rows": [{"minute": "09:33"}]}):
                read.return_value = report | mismatch
                with self.assertRaises(HTTPError) as error:
                    urlopen(path + urlencode(params), timeout=5)
                self.assertEqual(error.exception.code, 503)

    def test_published_market_experiment_viewer_reads_selected_snapshot_and_day(self):
        origin = self.url.split("/api/")[0]
        stock_path = "/api/market-monitor/stocks/601398.SH/experiments"
        start, end = "2026-01-05", "2026-01-06"
        snapshot = "a" * 64
        report = {"format": 1, "symbol": "601398.SH", "geometry_version": "test-geometry",
                  "morphology_version": "test-morphology", "t1_bar": end, "comparisons": {},
                  "data": {"symbol": "601398.SH", "t1": end, "actual_start": start, "data_version": snapshot},
                  "experiments": {"A": {"actual_start": start}, "E": {"actual_start": end}}}

        def get(path):
            with urlopen(origin + path, timeout=5) as response:
                return json.load(response)

        root = Path(self.directory.name) / "experiments"
        with patch.dict(os.environ, RESEARCH_MARKET_EXPERIMENT_DIR=str(root)):
            self.assertEqual(get(stock_path), {"experiments": []})
            run = root / "run"
            run.mkdir(parents=True)
            path = run / "experiment.sqlite"
            db = sqlite3.connect(path)
            try:
                db.executescript("""
                    CREATE TABLE manifest(json TEXT);
                    CREATE TABLE bars(day TEXT PRIMARY KEY, json TEXT);
                    CREATE TABLE variants(name TEXT PRIMARY KEY, json TEXT);
                    CREATE TABLE replay(day TEXT PRIMARY KEY, delta TEXT, meta TEXT);
                """)
                db.execute("INSERT INTO manifest VALUES (?)", (json.dumps(report),))
                for day in (start, end):
                    db.execute("INSERT INTO bars VALUES (?,?)", (day, json.dumps({"date": day})))
                    delta = {"strokes": {"put": [{"id": "s", "start": start, "as_of": day}], "remove": [],
                                         "stable_confirmed": 0, "changed_confirmed": []}}
                    db.execute("INSERT INTO replay VALUES (?,?,?)", (day, json.dumps(delta), "{}"))
                db.execute("INSERT INTO variants VALUES ('E',?)", (json.dumps({"strokes": []}),))
                db.commit()
            finally:
                db.close()
            original_bytes = path.read_bytes()
            archive = get(stock_path)["experiments"]
            self.assertEqual(len(archive), 1)
            entry = archive[0]
            self.assertEqual((entry["snapshotId"], entry["asOf"], entry["ruleVersion"]),
                             (snapshot, end, "test-geometry"))
            self.assertEqual(get("/api/market-monitor/experiments")["experiments"], archive)
            self.assertEqual(get(stock_path + f"?snapshotId={snapshot}&asOf={end}&ruleVersion=test-geometry")["experiments"], archive)
            self.assertEqual(get(stock_path + "?asOf=" + start), {"experiments": []})
            self.assertEqual(get(stock_path.replace("601398.SH", "000001.SZ")), {"experiments": []})
            self.assertEqual(get(stock_path.replace("601398.SH", "T000001.SH")), {"experiments": []})
            with self.assertRaises(HTTPError) as invalid_symbol:
                get(stock_path.replace("601398.SH", "T000001.SZ"))
            self.assertEqual(invalid_symbol.exception.code, 422)
            url = entry["viewerUrl"]
            with urlopen(origin + url, timeout=5) as page:
                self.assertEqual(page.headers.get_content_type(), "text/html")
                self.assertIn('json("api/experiment")', page.read().decode())
            self.assertEqual(get(url + "api/experiment"), {**report, "days": [start, end]})
            replay = get(url + "api/observation?day=" + start)
            self.assertEqual(replay["strokes"], [{"id": "s", "start": start, "as_of": start}])
            self.assertEqual(replay["bars"], [{"date": start}])
            self.assertEqual(get(url + "api/observation?variant=E")["bars"], [{"date": end}])
            for invalid in (url.replace("601398.SH", "000001.SZ"), url + "api/observation?variant=E&day=" + start,
                            url + "api/observation?day=2026-01-04"):
                with self.assertRaises(HTTPError) as caught:
                    get(invalid)
                self.assertEqual(caught.exception.code, 404)
            self.assertEqual(path.read_bytes(), original_bytes)

    def test_service_logs_filter_requests_and_link_to_the_research(self):
        endpoint = self.url.split("/api/")[0] + "/api/system/logs"

        def search(**filters):
            with urlopen(endpoint + "?" + urlencode(filters), timeout=5) as response:
                self.assertEqual(response.headers.get("Cache-Control"), "no-store")
                return json.load(response)

        self.assertIn("Web 服务已启动", [row["message"] for row in search(source="service")["logs"]])
        marker = "private-probe-value"
        job = self.request("", {**SAMPLE, "question": marker}, {"Idempotency-Key": marker})
        self.request("/" + job["id"])
        with self.assertRaises(HTTPError) as missing:
            self.request("/" + marker + "?token=" + marker)
        missing.exception.read()
        warning_logs = search(source="api", level="WARNING")["logs"]
        self.assertTrue(any(row["status"] == 404 and row["route"] == "/api/research/tasks/{task_id}"
                            for row in warning_logs))
        task_requests = search(source="api", query=job["id"])["logs"]
        self.assertEqual({row["method"] for row in task_requests}, {"POST", "GET"})
        self.assertTrue(all(row["taskId"] == job["id"] for row in task_requests))
        self.assertNotIn(marker, json.dumps(search(), ensure_ascii=False))
        first = search(limit=1, source="api")
        older = search(limit=1, source="api", before=first["nextCursor"])
        self.assertLess(older["logs"][0]["id"], first["logs"][0]["id"])
        self.assertEqual(search(limit=1, source="api"), first)
        self.assertEqual(search(until="2000-01-01T00:00:00Z")["logs"], [])
        for filters in ({"since": "2026-11-20T14:00"}, {"level": "INVALID"},
                        {"since": "2026-11-20T14:00:00Z", "until": "2026-11-20T13:00:00Z"}):
            with self.subTest(filters=filters), self.assertRaises(HTTPError) as caught:
                search(**filters)
            self.assertEqual(caught.exception.code, 422)

    def test_runtime_output_from_research_and_data_processes_is_searchable(self):
        base = self.url.split("/api/")[0]
        def output(**filters):
            url = base + "/api/system/logs?" + urlencode({"kind": "output", **filters})
            with urlopen(url, timeout=5) as response:
                return json.load(response)["logs"]

        with urlopen(base + "/api/data/tushare/datasets", timeout=10) as response:
            self.assertTrue(json.load(response)["datasets"])
        self.assertTrue(any(row.get("logger") == "tushare.cli" for row in output(query="tushare.cli")))

        job = self.request("", SAMPLE)
        self.assertEqual(self.request("/" + job["id"] + "/events")[-1][1]["status"], "succeeded")
        engine = output(source="engine", query=job["id"])
        self.assertTrue(any(row["logger"] == "research.engine" and "耗时" in row["message"] for row in engine))
        self.assertTrue(all("status" not in row for row in output()))
        self.assertNotIn(SAMPLE["question"], json.dumps(engine, ensure_ascii=False))

    def test_service_logs_remain_readable_when_research_queries_fail(self):
        from server.api import app
        endpoint = self.url.split("/api/")[0] + "/api/system/logs"
        failure = HTTPException(503, "private-backend-error-detail")
        with patch.object(app.state.store, "history", side_effect=failure):
            with self.assertRaises(HTTPError) as caught:
                self.request("")
            self.assertEqual(caught.exception.code, 503)
            caught.exception.read()
            with urlopen(endpoint + "?source=api&level=ERROR", timeout=5) as response:
                logs = json.load(response)["logs"]
        self.assertTrue(logs)
        self.assertEqual((logs[0]["status"], logs[0]["route"]), (503, "/api/research/tasks"))
        self.assertNotIn("private-backend-error-detail", json.dumps(logs))

    def test_workflow_catalog_selection_extension_evidence_and_invalid_scope(self):
        with urlopen(self.url.rsplit("/", 1)[0] + "/workflows", timeout=5) as response:
            catalog = json.load(response)
        review = next(item for item in catalog["workflows"] if item["id"] == "price-review")
        for patch_data in ({"workflowId": "unknown"}, {"workflowId": "price-review", "symbol": "A股市场"},
                           {"workflowId": "price-review", "marketId": "a" * 64}, {"workflow": review}):
            with self.subTest(patch=patch_data), self.assertRaises(HTTPError) as fail:
                self.request("", {**SAMPLE, **patch_data})
            self.assertEqual(fail.exception.code, 422)
        input_data = {**SAMPLE, "workflowId": "price-review"}
        job = self.request("", input_data, {"Idempotency-Key": "phase-four-review"})
        self.assertEqual(self.request("", input_data, {"Idempotency-Key": "phase-four-review"})["id"], job["id"])
        path = "/" + job["id"]
        self.assertEqual(job["config"]["workflow"], review)
        frames = self.request(path + "/events")
        self.assertEqual(frames[-1][1]["status"], "succeeded", frames[-1])
        events = [f["event"] for kind, f in frames if kind == "progress"]
        data = self.request(path + "/evidence")
        price, = data["series"]
        by_tool = {item["tool"]: item for item in data["extensions"]}
        method = by_tool["mcp_price_method"]
        audit = by_tool["audit_price_series"]
        self.assertEqual(set(audit["inputs"]), {price["evidence"], method["evidence"]})
        closes = [bar["close"] for bar in price["bars"]]
        self.assertAlmostEqual(audit["payload"]["changePct"], (closes[-1] / closes[0] - 1) * 100)
        for item in data["extensions"]:
            self.assertTrue(item["payload"])
            self.assertTrue(any(e["type"] == "tool.completed" and e.get("evidence") == item["evidence"] for e in events))
        sources = self.request(path + "/report")["sources"]
        for tool in ("mcp_price_method", "price_history", "audit_price_series"):
            self.assertTrue(any(tool in source for source in sources), tool)

    def test_evaluation_reopens_immutable_snapshot_and_replay_hides_later_evidence(self):
        from server.api import app
        from server.reviews import REVIEW_VERSION
        job = self.request("", {**SAMPLE, "workflowId": "leader-stock"})
        path = "/" + job["id"]
        self.assertEqual(self.request(path + "/events")[-1][1]["status"], "succeeded")
        saved = self.request(path + "/replay?asOf=2026-11-17")
        self.assertFalse(saved["reportAvailable"])
        self.assertTrue(all(b["date"] <= saved["asOf"] for s in saved["priceSeries"] for b in s["bars"]))
        self.assertTrue(all(s["confirmedAt"] <= saved["asOf"] for s in saved["signals"]))
        self.assertNotIn("2026-11-20", json.dumps(saved.get("observations")))
        params = {"taskId": job["id"], "horizon": 1, "feeBps": 3, "slippageBps": 5}
        evaluations = self.url.rsplit("/", 1)[0] + "/evaluations"
        def load_evaluation(suffix="", body=None):
            req = Request(evaluations + suffix, headers={"Content-Type": "application/json"},
                          data=json.dumps(body).encode() if body is not None else None)
            with urlopen(req, timeout=30) as response:
                return json.load(response)
        study = load_evaluation(body=params)
        self.assertEqual(study["evaluationVersion"], REVIEW_VERSION)
        self.assertGreater(study["summary"]["total"], 0)
        self.assertGreater(study["summary"]["matured"], 0)
        self.assertTrue(study["constraints"]["sessions"])
        self.assertEqual(load_evaluation(body=params)["id"], study["id"])
        self.assertEqual(load_evaluation("/" + study["id"]), study)
        self.assertEqual(load_evaluation("?taskId=" + job["id"])["evaluations"][0]["id"], study["id"])
        self.assertNotEqual(load_evaluation(body={**params, "slippageBps": 15})["id"], study["id"])
        transient_params = {**params, "feeBps": 12}
        with patch.object(app.state, "review_data_cli", side_effect=HTTPException(503, "交易日历暂时不可用")):
            partial = load_evaluation(body=transient_params)
        self.assertTrue(partial["constraints"]["temporarilyUnavailable"])
        recovered = load_evaluation(body=transient_params)
        self.assertNotEqual(partial["id"], recovered["id"])
        self.assertEqual(load_evaluation("/" + partial["id"]), partial)
        early = self.request("", {**SAMPLE, "date": "2026-11-17", "workflowId": "leader-stock"})
        self.assertEqual(self.request("/" + early["id"] + "/events")[-1][1]["status"], "succeeded")
        initial = load_evaluation(body={**params, "taskId": early["id"]})
        extended = load_evaluation(body={**params, "taskId": early["id"], "verificationTaskId": job["id"]})
        self.assertGreater(extended["summary"]["matured"], initial["summary"]["matured"])
        self.assertEqual(extended["researchAsOf"], "2026-11-17")
        self.assertEqual(extended["asOf"], SAMPLE["date"])
        with self.assertRaises(HTTPError) as earlier_verification:
            load_evaluation(body={**params, "verificationTaskId": early["id"]})
        self.assertEqual(earlier_verification.exception.code, 422)
        with self.assertRaises(HTTPError) as error:
            load_evaluation(body={**params, "verificationTaskId": "missing"})
        self.assertEqual(error.exception.code, 404)

    def test_specialized_reports_store_versioned_rules_and_actual_sources(self):
        for method in ("chan-theory", "dragon-tiger", "leader-stock", "limit-sentiment", "sector-rotation"):
            with self.subTest(method=method):
                symbol = "A股市场" if method == "sector-rotation" else SAMPLE["symbol"]
                job = self.request("", {**SAMPLE, "symbol": symbol, "workflowId": method})
                path = "/" + job["id"]
                frames = self.request(path + "/events")
                self.assertEqual(frames[-1][1]["status"], "succeeded", frames[-1])
                evidence = self.request(path + "/evidence")
                method_result = next(item for item in evidence["extensions"] if item["payload"].get("method") == method)
                self.assertTrue(method_result["inputs"])
                self.assertEqual(method_result["payload"]["version"], job["config"]["workflow"]["version"])
                if method == "chan-theory":
                    series = evidence["series"][0]
                    query = path + "/chanlun?" + urlencode({"evidence": series["evidence"]})
                    snapshot = self.request(query)
                    self.assertEqual(snapshot["bar_count"], len(series["bars"]))
                    self.assertEqual(snapshot["evidence_ids"], [series["evidence"]])
                    frozen = method_result["payload"]["details"]["snapshot"]
                    for key in ("rule_version", "data_version", "fractals", "strokes", "segments",
                                "centers", "divergences", "signals", "coverage"):
                        self.assertEqual(frozen[key], snapshot[key], key)
                    self.assertTrue(snapshot["fractals"])
                    early = self.request(query + "&asOf=" + series["bars"][0]["date"])
                    self.assertEqual((early["bar_count"], early["fractals"]), (1, []))
                    for suffix, code in (("/chanlun?evidence=absent", 404),
                                         ("/chanlun?evidence=e1&asOf=2099-01-01", 422)):
                        with self.assertRaises(HTTPError) as caught:
                            self.request(path + suffix)
                        self.assertEqual(caught.exception.code, code)
                self.assertTrue(any(method_result["tool"] in line for line in self.request(path + "/report")["sources"]))
        with self.assertRaises(HTTPError) as error:
            self.request("", {**SAMPLE, "workflowId": "sector-rotation"})
        self.assertEqual(error.exception.code, 422)

    def test_comparison_snapshot_binds_inputs_and_survives_research(self):
        params = {"mode": "offline", "symbol": SAMPLE["symbol"], "from": "2026-11-16",
                  "asOf": SAMPLE["date"], "benchmark": "000300.SH"}
        url = self.url.split("/api/")[0] + "/api/data/ashares/comparison?" + urlencode(params)
        with urlopen(url, timeout=20) as response:
            result = json.load(response)
        ref = result["snapshotId"]
        self.assertRegex(ref, r"^[0-9a-f]{64}$")
        with urlopen(url, timeout=20) as response:
            self.assertEqual(json.load(response), result)
        for patch_data, expected in (({"comparisonId": "0" * 64}, 404),
                                     ({"comparisonId": ref, "date": "2026-11-19"}, 422),
                                     ({"comparisonId": ref, "symbol": "000001.SZ"}, 422),
                                     ({"comparisonId": ref, "mode": "tushare"}, 422),
                                     ({"comparison": result["comparison"]}, 422)):
            with self.subTest(fields=list(patch_data)), self.assertRaises(HTTPError) as exc:
                self.request("", {**SAMPLE, **patch_data})
            self.assertEqual(exc.exception.code, expected)
        task = self.request("", {**SAMPLE, "comparisonId": ref})
        path = "/" + task["id"]
        frames = self.request(path + "/events")
        self.assertEqual(frames[-1][1]["status"], "succeeded")
        snapshots = self.request(path + "/evidence")["comparisons"]
        self.assertEqual([row["comparison"] for row in snapshots], [result["comparison"]])
        self.assertTrue(self.request(path + "/report")["sources"])

    def test_review_failure_and_retry_keep_the_submitted_workflow(self):
        job = self.request("", {**SAMPLE, "workflowId": "price-review", "symbol": "000001.SZ"})
        path = "/" + job["id"]
        frames = self.request(path + "/events")
        self.assertEqual(frames[-1][1]["status"], "failed", frames[-1])
        with self.assertRaises(HTTPError) as failed:
            self.request(path + "/report")
        self.assertEqual(failed.exception.code, 409)
        retry = self.request(path + "/retry", {}, {"Idempotency-Key": "retry-price-review"})
        self.assertEqual(retry["retryOf"], job["id"])
        self.assertEqual(retry["config"], job["config"])
        self.assertEqual(self.request(path + "/retry", {}, {"Idempotency-Key": "retry-price-review"})["id"], retry["id"])
        self.assertEqual(self.request("/" + retry["id"] + "/events")[-1][1]["status"], "failed")

    def test_market_research_uses_the_exact_dashboard_snapshot(self):
        params = urlencode({"mode": "offline", "from": "2026-11-16", "asOf": SAMPLE["date"]})
        for kind in ("breadth", "rotation"):
            with self.subTest(kind=kind):
                url = self.url.split("/api/")[0] + f"/api/data/ashares/market/{kind}?{params}"
                with urlopen(url, timeout=20) as response:
                    result = json.load(response)
                self.assertEqual(result["market"]["kind"], kind)
                with urlopen(url, timeout=20) as response:
                    self.assertEqual(json.load(response)["snapshotId"], result["snapshotId"])
                body = {**SAMPLE, "symbol": "A股市场", "marketId": result["snapshotId"]}
                for invalid in ({"date": "2026-11-19"}, {"symbol": "600519.SH"}, {"mode": "tushare"}, {"marketId": "0" * 64},
                                {"comparisonId": result["snapshotId"]}, {"market": result["market"]}):
                    with self.assertRaises(HTTPError):
                        self.request("", {**body, **invalid})
                path = "/" + self.request("", body)["id"]
                frames = self.request(path + "/events")
                self.assertEqual(frames[-1][1]["status"], "succeeded", frames[-1])
                evidence = self.request(path + "/evidence")["markets"]
                self.assertEqual([item["market"] for item in evidence], [result["market"]])
                self.assertIn("ashare_market", self.request(path + "/report")["sources"][0])
                self.assertEqual(self.request(path)["input"]["marketId"], result["snapshotId"])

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
        self.assertIn("3.96%", json.dumps(report["parts"][0], ensure_ascii=False))
        cited = events[-1]["event"]["sources"][0]["id"]
        series = self.request(path + "/evidence")["series"]
        self.assertEqual([s["evidence"] for s in series], [cited])
        self.assertEqual(series[0]["bars"][0], dict(date="2026-11-16", open=100, high=102,
                                                  low=99, close=101, volume=100000, adjFactor=1))
        self.assertEqual(series[0]["bars"][-1]["date"], series[0]["asOf"])
        self.assertEqual(len(series[0]["bars"]), 5)
        self.stop()
        self.launch()
        self.assertEqual(self.request(path + "/report"), report)
        self.assertEqual(self.request(path + "/evidence"), {"series": series})
        resumed = self.request(path + "/events", headers={"Last-Event-ID": str(events[2]["seq"])})
        self.assertEqual(resumed, [("progress", e) for e in events[3:]] + [frames[-1]])

    def test_session_followup_after_restart_keeps_both_reports(self):
        first = self.request("", SAMPLE)
        self.assertEqual(self.request("/" + first["id"] + "/events")[-1][1]["status"], "succeeded")
        original = self.request("/" + first["id"] + "/report")
        self.stop()
        self.launch()
        tasks_url = self.url
        self.url = tasks_url.removesuffix("tasks") + "sessions"
        path = "/" + first["sessionId"]
        self.assertEqual(self.request("?symbol=600519")["sessions"][0]["id"], first["sessionId"])
        followup = {"date": SAMPLE["date"], "question": "根据上轮研究复核区间收盘价"}
        headers = {"Idempotency-Key": "followup-restart"}
        second = self.request(path + "/runs", followup, headers)
        self.assertEqual(second["runNumber"], 2)
        self.assertEqual(second["sessionId"], first["sessionId"])
        self.assertEqual(self.request(path + "/runs", followup, headers)["id"], second["id"])
        with self.assertRaises(HTTPError) as invalid:
            self.request(path + "/runs", {**followup, "sessionContext": {"runs": []}})
        self.assertEqual(invalid.exception.code, 422)
        self.url = tasks_url
        self.assertEqual(self.request("/" + second["id"] + "/events")[-1][1]["status"], "succeeded")
        self.assertEqual(self.request("/" + first["id"] + "/report"), original)
        self.assertIn("parts", self.request("/" + second["id"] + "/report"))
        self.url = tasks_url.removesuffix("tasks") + "sessions"
        self.assertEqual(self.request(path)["runCount"], 2)
        self.assertEqual([r["id"] for r in self.request(path + "/history")["runs"]], [second["id"], first["id"]])

    def test_instrument_directory_validates_pages_and_searches_one_gateway_snapshot(self):
        base = self.url.split("/api/research")[0] + "/api/data/tushare/instruments?"
        raw = {"kind": "stock", "source": "Tushare", "warnings": ["测试目录覆盖提示"],
               "items": [{"symbol": "000001.SZ", "name": "平安银行", "pinyin": "PAYH"},
                         {"symbol": "600519.SH", "name": "贵州茅台", "pinyin": "GZMT"}]}
        with patch("server.api.run_data_process", return_value=raw) as provider:
            for params in ({"kind": "fund"}, {"kind": "stock", "limit": 0}, {"kind": "stock", "offset": -1}):
                with self.assertRaises(HTTPError) as invalid:
                    urlopen(base + urlencode(params), timeout=5)
                with invalid.exception as response:
                    self.assertEqual(response.code, 422)
            provider.assert_not_called()
            for query in ("贵州", "GZMT", "600519.sh"):
                with urlopen(base + urlencode({"kind": "stock", "q": query, "limit": 1}), timeout=5) as response:
                    page = json.load(response)
                self.assertEqual(page["items"], raw["items"][1:])
                self.assertEqual((page["total"], page["directoryTotal"]), (1, 2))
                self.assertEqual(page["warnings"], raw["warnings"])
                self.assertTrue(page["updatedAt"])
            with urlopen(base + "kind=stock&limit=1&offset=1", timeout=5) as response:
                self.assertEqual(json.load(response)["total"], 2)
            self.assertEqual(provider.call_count, 1)
            self.assertEqual(provider.call_args.args, (["--instruments", "stock"],))

    def test_failed_tasks_and_invalid_input(self):
        path = "/" + self.request("", dict(SAMPLE, date="2020-01-02"))["id"]
        frames = self.request(path + "/events")
        self.assertEqual(frames[-1][1]["status"], "failed")
        filters = urlencode({"kind": "output", "source": "engine", "level": "ERROR", "query": path[1:]})
        with urlopen(self.url.split("/api/")[0] + "/api/system/logs?" + filters, timeout=5) as response:
            failure, = json.load(response)["logs"]
        self.assertEqual(failure["logger"], "research.engine")
        self.assertIn("at ", failure["traceback"])
        self.assertNotIn(SAMPLE["question"], failure["traceback"])
        self.assertTrue(self.request(path)["error"])
        self.assertEqual(self.request(path + "/evidence"), {"series": []})
        with self.assertRaises(HTTPError) as caught:
            self.request(path + "/report")
        self.assertEqual(caught.exception.code, 409)
        with patch("server.settings.read_runtime", return_value={"tushareConfigured": False, "defaultProfile": None}), \
                self.assertRaises(HTTPError) as unconfigured:
            self.request("", dict(SAMPLE, mode="tushare"))
        self.assertEqual(unconfigured.exception.code, 422)
        history = self.request("")["tasks"]
        self.assertEqual([job["id"] for job in history], [path[1:]])
        self.assertTrue(all(job["createdAt"] for job in history))
        self.assertEqual(self.request("?limit=1&offset=1")["tasks"], history[1:])
        with self.assertRaises(HTTPError) as caught:
            self.request("", dict(SAMPLE, symbol="AAPL"))
        self.assertEqual(caught.exception.code, 422)

    def test_queue_survives_api_restart_and_external_worker_runs_retry(self):
        self.stop()
        with patch.dict(os.environ, RESEARCH_EMBEDDED_WORKER="0"):
            self.launch()
            headers = {"Idempotency-Key": "submit-once"}
            original = self.request("", SAMPLE, headers)
            self.assertEqual(original["status"], "queued")
            self.assertEqual(self.request("", SAMPLE, headers)["id"], original["id"])
            with self.assertRaises(HTTPError) as conflict:
                self.request("", dict(SAMPLE, question="different"), headers)
            self.assertEqual(conflict.exception.code, 409)
            path = "/" + original["id"]
            self.assertEqual(self.request(path + "/cancel", {})["status"], "cancelled")
            retried = self.request(path + "/retry", {}, {"Idempotency-Key":"try-again"})
            self.assertEqual(self.request(path + "/retry", {}, {"Idempotency-Key":"try-again"})["id"], retried["id"])
            self.assertEqual(retried["config"], original["config"])
            self.assertEqual(self.request(path)["retryIds"], [retried["id"]])
            self.assertEqual(self.request("?symbol=600519&status=queued")["tasks"][0]["id"], retried["id"])
            self.stop()
            self.launch()
            # Spawn holds the actual worker handle, including inside a Windows virtual environment.
            child = multiprocessing.get_context("spawn").Process(target=worker_main)
            child.start()
            try:
                frames = self.request("/" + retried["id"] + "/events")
                self.assertEqual(frames[-1][1]["status"], "succeeded", frames[-1][1]["error"])
                self.assertEqual(self.request("/" + retried["id"] + "/report")["model"], "offline-fixture")
                self.assertEqual(self.request(path)["status"], "cancelled")
            finally:
                child.terminate()
                child.join(timeout=10)
                if child.is_alive():
                    child.kill()
                    child.join(timeout=10)
                self.assertFalse(child.is_alive())
                child.close()

    def test_tushare_data_without_a_model(self):
        base = self.url.removesuffix("/api/research/tasks") + "/api/data/tushare"
        with urlopen(base + "/datasets", timeout=10) as response:
            catalog = json.load(response)["datasets"]
        self.assertIn("daily_basic", [dataset["id"] for dataset in catalog])

        calls = []

        class Gateway(BaseHTTPRequestHandler):
            code = 0

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                calls.append((self.path, payload["api_name"]))
                fields = payload["fields"].split(",")
                record = {"ts_code": "000001.SZ", "trade_date": "20200930"}
                if payload["api_name"] == "index_classify":
                    level = payload["params"]["level"]
                    codes = {"L1": "801780.SI", "L2": "801782.SI", "L3": "851911.SI"}
                    record = {"index_code": codes[level], "industry_name": "银行" + level, "level": level,
                              "is_pub": "1", "src": "SW2021"}
                elif payload["api_name"] == "index_basic":
                    record = {"ts_code": "801780.SI", "name": "银行", "market": "SW", "category": "行业指数"}
                body = json.dumps({"code": self.code, "msg": payload["token"], "data": {
                    "fields": fields, "items": [[record.get(field, 1.0) for field in fields]]
                }}).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), Gateway) as gateway:
            thread = Thread(target=gateway.serve_forever)
            thread.start()
            try:
                url = f"http://127.0.0.1:{gateway.server_port}/tushare/sdk"
                with patch.dict(os.environ, TUSHARE_TOKEN="local-test-only", TUSHARE_BASE_URL=url):
                    directory = base + "/instruments?kind=industry&"
                    for term in ["801780.si", "银行L1"]:
                        with urlopen(directory + urlencode({"q": term}), timeout=10) as response:
                            page = json.load(response)
                        self.assertEqual((page["total"], page["directoryTotal"]), (1, 3))
                        self.assertEqual(page["items"][0]["symbol"], "801780.SI")
                    query = "/query?dataset=daily_basic&symbol=000001.SZ&asOf=2020-09-30&limit=1"
                    with urlopen(base + query, timeout=10) as response:
                        result = json.load(response)
                    with self.assertRaises(HTTPError) as caught:
                        urlopen(base + query.replace("daily_basic", "unknown_dataset"), timeout=10)
                    with caught.exception as response:
                        self.assertEqual(response.code, 422)
                    Gateway.code = 403
                    with self.assertRaises(HTTPError) as denied:
                        urlopen(base + query, timeout=10)
                    with denied.exception as response:
                        self.assertEqual(response.code, 403)
                        self.assertNotIn(b"local-test-only", response.read())
            finally:
                gateway.shutdown()
                thread.join(timeout=5)
        row = dict(zip(result["fields"], result["rows"][0], strict=True))
        self.assertEqual((row["ts_code"], row["trade_date"]), ("000001.SZ", "20200930"))
        self.assertEqual(result["asOf"], "2020-09-30")
        self.assertEqual(calls, [("/tushare/sdk", "index_classify")] * 3 + [("/tushare/sdk", "index_basic")]
                         + [("/tushare/sdk", "daily_basic")] * 2)
