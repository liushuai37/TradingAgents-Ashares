"""Exercise operator changes and the real supervised stdio transport with an isolated ledger."""

import json
import os
import tempfile
import unittest
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from sqlalchemy import func, select

from server.api import app
from server.framework_instances import canonical
from server.market_collection import SHANGHAI
from server.position_exit import rules
from server.tests import test_console, test_manual_turtle_observations as archives, test_session_mcp
from server.tests.test_research_search import private_pg


class SessionExitTest(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(
            patch.dict(
                os.environ,
                RESEARCH_MARKET_EXPERIMENT_DIR=str(root),
                RESEARCH_EMBEDDED_WORKER="0",
                MARKET_DATA_URL="http://127.0.0.1:1",
            )
        )
        fixture = archives.ManualTurtleObservationsTest()
        fixture.publish(root, "published", "test-daily", 1)
        console = test_console.ConsoleTest()
        self.addCleanup(console.doCleanups)
        console.setUp()
        console.url = console.url.removesuffix("/tasks")
        self.http = console.request
        self.url = console.url
        self.store = app.state.store
        self.sym = fixture.stock
        self.day = datetime.now(SHANGHAI).date()
        state = next(
            s
            for s in self.http("/frameworks/turtle/states?symbol=" + self.sym)["states"]
            if s["variant"] == "20-10"
        )
        self.inst = self.http(
            "/framework-instances/" + self.sym,
            {"frameworkId": "turtle", "samplingPeriod": "1d", "stateId": state["stateId"]},
        )["instanceId"]
        self.data = {
            "symbol": self.sym,
            "mode": "offline",
            "date": fixture.day,
            "frameworkInstanceIds": [self.inst],
            "question": "按冻结观察核对海龟退出规则",
        }
        self.first = self.http("/tasks", self.data)
        self.sid = self.first["sessionId"]
        self.owner = {"X-Research-Decision": "user"}
        self.params = urlencode({"symbol": self.sym, "mode": "offline", "strategy": "突破"})
        self.view = "/portfolio/exit-condition?" + self.params
        self.search = (
            "/portfolio/exit-condition/sources?" + self.params + "&instanceId=" + self.inst
        )

    def claim(self, job):
        actual = self.store.claim()
        self.assertEqual(actual["id"], job["id"])
        return actual

    def complete(self, job, refs=("e1",), cited=("e1",), displayed=None):
        run = self.claim(job)
        rid = run["id"]
        (header,) = self.http(f"/sessions/{run['sessionId']}/runs/{rid}/frameworks")["frameworks"]

        def packet(seq, event):
            return {"seq": seq, "ts": datetime.now(UTC).isoformat(), "event": event}

        tool = "read_framework_snapshots"
        for seq, eid in enumerate(refs):
            self.assertTrue(
                self.store.event(
                    rid,
                    run["lease"],
                    packet(seq, {"type": "tool.completed", "call": "call" + eid, "evidence": eid}),
                    extension={"tool": tool, "evidence": eid, "payload": {"frameworks": [header]}},
                )
            )
        report = {
            "title": "工行海龟研究",
            "text": "已归档报告",
            "sources": [f"[{i + 1}] {tool}" for i in range(len(cited))]
            if displayed is None
            else displayed,
        }
        event = {
            "type": "turn.completed",
            "answer": "已归档 " + ",".join(cited),
            "sources": [{"id": eid, "n": n, "tool": tool} for n, eid in enumerate(cited, 1)],
        }
        self.assertTrue(
            self.store.finish(
                rid, run["lease"], report=report, final_event=packet(len(refs), event)
            )
        )
        return sha256(canonical(report)).hexdigest()

    def fill(self, session, strategy, key):
        trade_day = self.day - timedelta(days=1)
        while trade_day.weekday() >= 5:
            trade_day -= timedelta(days=1)
        return self.http(
            "/portfolio/trades",
            {
                "symbol": self.sym,
                "mode": "offline",
                "sessionId": session,
                "strategy": strategy,
                "side": "buy",
                "quantity": 100,
                "price": "9.10",
                "fees": "1",
                "time": "14:45",
                "date": trade_day.isoformat(),
            },
            {"Idempotency-Key": key},
        )

    def put(self, body, key, **headers):
        request = Request(
            self.url + self.view,
            data=json.dumps(body).encode(),
            method="PUT",
            headers={
                "Content-Type": "application/json",
                "Idempotency-Key": key,
                **self.owner,
                **headers,
            },
        )
        with urlopen(request, timeout=15) as response:
            return json.load(response)

    def test_explicit_report_must_cite_a_frozen_matching_observation(self):
        digest = self.complete(self.first)
        self.fill(self.sid, "突破", "first")
        foreign = self.http("/tasks", self.data)
        self.complete(foreign)
        self.fill(foreign["sessionId"], "对照", "second")
        addition = f"/sessions/{self.sid}/runs"
        uncited = self.http(addition, {"date": self.data["date"], "question": "不引用框架"})
        self.complete(uncited, cited=())
        mislabeled = self.http(
            addition, {"date": self.data["date"], "question": "展示文稿与终态引用不一致"}
        )
        self.complete(mislabeled, displayed=["[1] unrelated_tool"])
        multiple = self.http(addition, {"date": self.data["date"], "question": "两份冻结证据"})
        self.complete(multiple, refs=("e1", "e2"), cited=("e1", "e2"))
        first_page = self.http(self.search + "&limit=2")
        self.assertEqual([r["runId"] for r in first_page["items"]], [multiple["id"]] * 2)
        (item,) = self.http(self.search + "&limit=2&offset=" + str(first_page["nextOffset"]))[
            "items"
        ]
        self.assertEqual(
            (item["runId"], item["evidenceId"], item["reportDigest"]),
            (self.first["id"], "e1", digest),
        )
        pending = self.http(addition, {"question": "运行中的报告", "date": self.day.isoformat()})
        self.claim(pending)
        settings = {
            "instanceId": self.inst,
            "condition": "channel_exit",
            "reason": "按用户选择的海龟通道规则监控",
            "expectedRevision": self.http(self.view)["revision"],
            "sourceRunId": self.first["id"],
        }
        invalid = (
            {"sourceRunId": uncited["id"]},
            {"sourceRunId": mislabeled["id"]},
            {"sourceRunId": multiple["id"]},
            {"sourceEvidenceId": "e9"},
            {"sourceRunId": foreign["id"]},
            {"sourceRunId": pending["id"]},
            {"instanceId": "d" * 64},
            {"source": {"runId": self.first["id"]}},
            {"instanceId": None, "condition": None},
        )
        for payload in invalid:
            with self.subTest(payload=payload), self.assertRaises(HTTPError) as blocked:
                self.put({**settings, **payload}, "refused")
            self.assertIn(blocked.exception.code, (409, 422))
        with self.assertRaises(HTTPError) as browser:
            self.put(settings, "cross", **{"Sec-Fetch-Site": "cross-site"})
        self.assertEqual(browser.exception.code, 403)
        applied = self.put(settings, "change")
        self.assertEqual(applied["source"], item)
        self.assertEqual(self.put({**settings, "sourceEvidenceId": "e1"}, "change"), applied)
        with self.assertRaises(HTTPError) as stale:
            self.put({**settings, "condition": "protective_stop"}, "stale")
        self.assertEqual(stale.exception.code, 409)
        self.assertEqual(self.http(self.view)["quantity"], 100)

    def test_supervised_exit_is_frozen_until_human_confirmation(self):
        self.complete(self.first)
        own = self.fill(self.sid, "突破", "own")
        unrelated = self.http("/tasks", self.data)
        self.complete(unrelated)
        self.fill(unrelated["sessionId"], "独立", "other")
        path = f"/sessions/{self.sid}"
        created = self.http(
            path + "/runs", {"date": self.day.isoformat(), "question": "核对工行持仓的动态退出提醒"}
        )
        run = self.claim(created)

        def call(*args, job=run, lease=None):
            return test_session_mcp.SessionMcpTest().stdio(
                self.sid,
                job["id"],
                self.day.isoformat(),
                self.url.removesuffix("/api/research"),
                list(args),
                lease or job["lease"],
            )

        fetch = ("query_dynamic_exit", {"strategy": "突破"})
        choices = ("query_exit_sources", {"strategy": "突破", "instanceId": self.inst})
        (view, refs, foreign) = call(fetch, choices, ("query_dynamic_exit", {"strategy": "独立"}))
        state = view["structuredContent"]
        (ref,) = refs["structuredContent"]["items"]
        self.assertEqual(
            (state["cycleId"], state["revision"], ref["runId"]),
            (own["id"], self.http(self.view)["revision"], self.first["id"]),
        )
        self.assertIsNone(foreign["structuredContent"]["cycleId"])
        self.assertEqual(foreign["structuredContent"]["choices"], [])
        self.assertTrue(call(fetch, lease="invalid")[0]["isError"])
        draft = {
            "strategy": "突破",
            "instanceId": self.inst,
            "expectedRevision": state["revision"],
            "condition": "protective_stop",
            "sourceRunId": self.first["id"],
        }
        proposed = ("set_dynamic_exit", draft)
        denied, other, one, two = call(
            ("set_dynamic_exit", {**draft, "sourceRunId": unrelated["id"]}),
            ("set_dynamic_exit", {**draft, "strategy": "独立"}),
            proposed,
            proposed,
        )
        self.assertTrue(denied["isError"] and other["isError"])
        receipt = one["structuredContent"]
        self.assertEqual(
            (receipt["status"], receipt["id"]), ("pending", two["structuredContent"]["id"])
        )
        self.assertIsNone(self.http(self.view)["rule"])
        (pending,) = self.http(path + "/proposals?status=pending")["proposals"]
        self.assertEqual(
            (pending["payload"]["reason"], pending["payload"]["sourceEvidenceId"]), ("", "e1")
        )
        confirm = path + "/proposals/" + receipt["id"] + "/confirm"
        result = self.http(confirm, {}, self.owner)
        self.assertEqual(self.http(confirm, {}, self.owner), result)
        self.assertEqual(self.http(self.view)["rule"]["source"]["evidenceId"], "e1")
        self.assertEqual(call(fetch)[0]["structuredContent"]["revision"], state["revision"])
        self.store.finish(run["id"], run["lease"], error="模拟原轮重试")
        late = self.http(
            path + "/runs", {"date": self.data["date"], "question": "原轮结束后才完成的报告"}
        )
        self.complete(late)
        self.assertEqual(len(self.http(self.search)["items"]), 2)
        retry = self.claim(self.http("/tasks/" + run["id"] + "/retry", {}))
        frozen, denied, repeated = call(
            choices, ("set_dynamic_exit", {**draft, "sourceRunId": late["id"]}), proposed, job=retry
        )
        self.assertEqual(len(frozen["structuredContent"]["items"]), 1)
        self.assertTrue(denied["isError"])
        self.assertEqual(repeated["structuredContent"]["resultId"], result["resultId"])
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(rules)), 1)


@unittest.skipUnless(
    os.environ.get("RESEARCH_TEST_PG_BIN"), "Set RESEARCH_TEST_PG_BIN for isolated PostgreSQL"
)
class PostgresSessionExitTest(SessionExitTest):
    def setUp(self):
        work = self.enterContext(tempfile.TemporaryDirectory())
        url = self.enterContext(private_pg(work))
        self.enterContext(
            patch("server.api.database_url", return_value=url.render_as_string(hide_password=False))
        )
        self.enterContext(patch.dict(os.environ, RESEARCH_LOG_PATH=str(Path(work) / "console.log")))
        super().setUp()
