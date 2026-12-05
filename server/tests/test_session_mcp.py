"""Read a real offline report and its evidence through a scoped MCP subprocess."""
import json
import os
from pathlib import Path
import subprocess
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlsplit
from urllib.error import HTTPError
from unittest.mock import patch

from sqlalchemy import func, select, update
from server.api import app
from server.portfolio import fills
from server.portfolio_cash import flows
from server.session_proposals import proposals

from server.tests import test_console as console_tests
from server.worker import worker_command


class SessionMcpTest(unittest.TestCase):
    def wait_for_report(self, console, run_path):
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            task = console.request(run_path)
            if task["status"] not in {"queued", "running", "cancelling"}:
                self.assertEqual(task["status"], "succeeded", task.get("error"))
                return
            time.sleep(0.1)
        self.fail(f"Offline worker did not complete {run_path} before the deadline")

    def test_stdio_archive_matches_the_http_report_and_evidence(self):
        self.enterContext(patch.dict(os.environ, RESEARCH_EMBEDDED_WORKER="1"))
        console = console_tests.ConsoleTest()
        self.addCleanup(console.doCleanups)
        console.setUp()
        self.assertIsNotNone(app.state.workers)
        job = console.request("", console_tests.SAMPLE)
        job_path = "/" + job["id"]
        self.wait_for_report(console, job_path)
        report = console.request(job_path + "/report")
        evidence = console.request(job_path + "/evidence")
        other = console.request("", console_tests.SAMPLE)
        self.wait_for_report(console, "/" + other["id"])
        base = urlsplit(console.url)
        origin = base.scheme + "://" + base.netloc
        day = job["input"]["date"]
        console.url = origin + "/api/research/portfolio"
        stock = job["input"]["symbol"]
        earlier = {"date": "2026-11-18", "mode": "offline"}
        fill = {**earlier, "symbol": stock, "time": "10:00", "side": "buy", "quantity": 100,
                "price": 5, "fees": 1, "judgment": "单独会话的私人说明"}
        console.request("/cash-flows", {**earlier, "kind": "opening", "amount": 2000, "note": "资金单私有备注"},
                        {"Idempotency-Key": "account-opening"})
        own = console.request("/trades", {**fill, "sessionId": job["sessionId"], "strategy": "A"},
                              {"Idempotency-Key": "first-strategy"})
        foreign = console.request("/trades", {**fill, "sessionId": other["sessionId"], "strategy": "B"},
                                  {"Idempotency-Key": "second-strategy"})
        console.url = origin + "/api/research/sessions/" + job["sessionId"]
        second = console.request("/runs", {"date": day, "question": "复核原报告的冻结证据"})
        console.url = origin + "/api/research/portfolio"
        late = console.request("/trades", {**fill, "sessionId": job["sessionId"], "strategy": "A", "quantity": 12},
                               {"Idempotency-Key": "backdated-after-anchor"})
        console.url = origin + "/api/research/tasks"
        self.wait_for_report(console, "/" + second["id"])
        cases = [
            ("query_session", {}),
            ("query_session_history", {}),
            ("query_reports", {"runId": job["id"], "limit": 20}),
            ("query_evidence", {"runId": job["id"], "limit": 20}),
            ("query_evidence", {"runId": other["id"]}),
            ("query_reports", {"runId": second["id"]}),
            ("query_session_history", {"asOf": "2026-11-21"}),
            ("query_positions", {}), ("query_account_assets", {}), ("query_trades", {}), ("query_monitor_status", {}),
            ("query_positions", {"asOf": "2026-11-17"}),
        ]
        results = self.stdio(job["sessionId"], second["id"], day, origin, cases)
        self.assertEqual(results[0]["structuredContent"]["runCount"], 1)
        self.assertEqual([r["runId"] for r in results[1]["structuredContent"]["runs"]], [job["id"]])
        for result, expected in zip(results[2:4], (report, evidence)):
            page = result["structuredContent"]
            self.assertIsNone(page["nextOffset"])
            self.assertEqual(json.loads("".join(page["items"])), expected)
        self.assertTrue(all(result.get("isError") for result in results[4:7]))
        positions, assets, trades, monitor, earlier = [r["structuredContent"] for r in results[7:]]
        self.assertEqual(next(p["quantity"] for p in positions["items"] if p["scope"] == "session-stock"), 100)
        self.assertEqual(next(p["quantity"] for p in positions["items"] if p["scope"] == "account-stock"), 200)
        self.assertEqual({p["strategy"]: p["quantity"] for p in positions["items"] if p["scope"] == "account-strategy"},
                         {"A": 100, "B": 100})
        self.assertEqual(assets["items"][0]["cash"], 998)
        self.assertEqual([t["id"] for t in trades["items"]], [own["id"]])
        self.assertTrue(monitor["items"][0]["required"])
        self.assertEqual(monitor["items"][0]["executionStatus"], "unverified")
        self.assertEqual(earlier["items"][0]["quantity"], 0)
        output = json.dumps(results[7:], ensure_ascii=False)
        for private in (other["sessionId"], foreign["id"], late["id"], fill["judgment"], "资金单私有备注"):
            self.assertNotIn(private, output)

    def test_real_mcp_drafts_require_separate_atomic_operator_approval(self):
        runtime = patch.dict(os.environ, RESEARCH_EMBEDDED_WORKER="0")
        runtime.start()
        self.addCleanup(runtime.stop)
        console = console_tests.ConsoleTest()
        self.addCleanup(console.doCleanups)
        console.setUp()
        job = console.request("", console_tests.SAMPLE)
        tasks_url = console.url
        other = console.request("", console_tests.SAMPLE)
        store = app.state.store
        anchor = store.claim()
        self.assertEqual(anchor["id"], job["id"])
        day, sid = job["input"]["date"], job["sessionId"]
        origin = tasks_url.split("/api/")[0]
        scope = origin + "/api/research/sessions/"
        console.url = scope + sid
        purchase = dict(date=day, time="10:25", side="buy", price="5.50", fees="1.00", quantity=100,
                        strategy="趋势", judgment="用户记录的实际交割")
        cash = dict(date=day, amount="2000", kind="opening", note="期初资金")
        cases = [("record_trade", purchase), ("record_trade", {**purchase, "price": "5.5"}),
                 ("record_cash_flow", cash), ("record_cash_flow", {**cash, "amount": "100", "kind": "deposit"}),
                 ("record_cash_flow", {**cash, "amount": "20", "kind": "deposit"}),
                 ("record_trade", {**purchase, "date": "2026-11-21"}), ("record_trade", {**purchase, "sessionId": "other"})]
        outcomes = self.stdio(sid, job["id"], day, origin, cases, anchor["lease"])
        receipts = [r["structuredContent"] for r in outcomes[:5]]
        self.assertEqual(receipts[0]["id"], receipts[1]["id"])
        self.assertTrue(all(r["status"] == "pending" for r in receipts))
        self.assertTrue(all(r.get("isError") for r in outcomes[5:]))
        console.stop()
        console.launch()
        store = app.state.store
        tasks_url = console.url
        origin = tasks_url.split("/api/")[0]
        scope = origin + "/api/research/sessions/"
        console.url = scope + sid
        def count(table):
            with store.db.connect() as conn:
                return conn.scalar(select(func.count()).select_from(table))
        self.assertEqual((count(fills), count(flows), count(proposals)), (0, 0, 4))
        self.assertEqual(len(console.request("/proposals?status=pending")["proposals"]), 4)
        receipt = "/proposals/" + receipts[0]["id"]
        header = {"X-Research-Decision": "user"}
        with self.assertRaises(HTTPError) as missing:
            console.request(receipt + "/confirm", {})
        self.assertEqual(missing.exception.code, 422)
        with self.assertRaises(HTTPError) as cross:
            console.request(receipt + "/confirm", {}, {**header, "Sec-Fetch-Site": "cross-site"})
        self.assertEqual(cross.exception.code, 403)
        console.url = scope + other["sessionId"]
        with self.assertRaises(HTTPError) as wrong:
            console.request(receipt + "/confirm", {}, header)
        self.assertEqual(wrong.exception.code, 404)
        console.url = scope + sid
        self.assertEqual(console.request("/proposals/" + receipts[2]["id"] + "/confirm", {}, header)["status"], "confirmed")
        with ThreadPoolExecutor(max_workers=2) as pool:
            books = list(pool.map(lambda _: console.request(receipt + "/confirm", {}, header), range(2)))
        self.assertEqual(books[0], books[1])
        self.assertEqual((count(fills), count(flows)), (1, 1))
        rejected = "/proposals/" + receipts[3]["id"]
        self.assertEqual(console.request(rejected + "/reject", {}, header)["status"], "rejected")
        with self.assertRaises(HTTPError) as changed:
            console.request(rejected + "/confirm", {}, header)
        self.assertEqual(changed.exception.code, 409)
        with store._write() as conn:
            conn.execute(update(proposals).where(proposals.c.id == receipts[4]["id"]).values(expires_at="2000-01-01"))
        self.assertEqual(len(console.request("/proposals?status=expired")["proposals"]), 1)
        with self.assertRaises(HTTPError) as stale:
            console.request("/proposals/" + receipts[4]["id"] + "/confirm", {}, header)
        self.assertEqual(stale.exception.code, 409)
        store.finish(job["id"], anchor["lease"], error="retry test")
        closed = self.stdio(sid, job["id"], day, origin, [("record_trade", purchase)], anchor["lease"])
        self.assertTrue(closed[0]["isError"])
        console.url = tasks_url
        store.cancel(other["id"])
        retried = console.request("/" + job["id"] + "/retry", {})
        retry_lease = store.claim()
        self.assertEqual(retried["id"], retry_lease["id"])
        same = self.stdio(sid, retried["id"], day, origin, [("record_trade", purchase)], retry_lease["lease"])
        self.assertEqual(same[0]["structuredContent"]["resultId"], books[0]["resultId"])
        self.assertEqual((count(fills), count(flows), count(proposals)), (1, 1, 4))

    def stdio(self, session_id, run_id, day, origin, cases, lease=None):
        bun, script = worker_command("src/web/extensions/mcp-session-server.ts")
        messages = [
            {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26", "capabilities": {},
                                                          "clientInfo": {"name": "console-test", "version": "1"}}},
            {"method": "notifications/initialized"},
            *[{"id": i, "method": "tools/call", "params": {"name": name, "arguments": args}}
              for i, (name, args) in enumerate(cases, 2)],
        ]
        # Allow each request to finish before closing stdin, which requests shutdown of a stdio server.
        root = Path(__file__).resolve().parents[2]
        env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "TEMP", "TMP") if key in os.environ}
        child = subprocess.Popen([bun, "--no-env-file", script], cwd=root, stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, env={**env, "RESEARCH_SESSION_ID": session_id,
                                 "RESEARCH_RUN_ID": run_id, "RESEARCH_AS_OF": day, "RESEARCH_CONSOLE_URL": origin,
                                 **({"RESEARCH_PROPOSAL_LEASE": lease} if lease else {})},
                                 text=True, encoding="utf-8")
        with ThreadPoolExecutor(max_workers=1) as reader:
            try:
                results = []
                for msg in messages:
                    child.stdin.write(json.dumps({"jsonrpc": "2.0", **msg}) + "\n")
                    child.stdin.flush()
                    if "id" in msg:
                        response = json.loads(reader.submit(child.stdout.readline).result(timeout=12))
                        self.assertEqual(response["id"], msg["id"])
                        if msg["method"] == "tools/call":
                            results.append(response["result"])
            finally:
                child.stdin.close()
                try:
                    child.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait(timeout=5)
                child.stdout.close()
        return results
