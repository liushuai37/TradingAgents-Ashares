"""Exercise read-only disclosures via HTTP and actual leased MCP subprocesses."""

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

from sqlalchemy import update

from server.api import app
from server.market_collection import SHANGHAI
from server.portfolio_sessions import trade_links
from server.store import tasks
from server.tests import test_console, test_session_mcp
from server.tests.test_research_search import private_pg


async def no_monitor(store, stop):
    await stop.wait()


class SessionDisclosureTest(unittest.TestCase):
    def test_held_strategy_reads_known_rows_only_and_retry_reuses_original_boundary(self):
        from server.position_disclosures import poll_symbol

        self.enterContext(
            patch.dict(
                os.environ, RESEARCH_EMBEDDED_WORKER="0", MARKET_DATA_URL="http://127.0.0.1:1"
            )
        )
        self.enterContext(patch("server.api.run_monitor", no_monitor))
        self.enterContext(patch("server.api.run_disclosures", no_monitor))
        upstream = self.enterContext(
            patch(
                "server.position_disclosures._read",
                side_effect=AssertionError("查询发起了供应商采集"),
            )
        )
        console = test_console.ConsoleTest()
        self.addCleanup(console.doCleanups)
        console.setUp()
        console.url = console.url.removesuffix("/tasks")
        http = console.request
        store = app.state.store
        sym = "601398.SH"
        at = datetime.now(UTC) - timedelta(hours=6)
        day = at.astimezone(SHANGHAI).date()
        opened = day - timedelta(days=4)
        while opened.weekday() >= 5:
            opened -= timedelta(days=1)
        data = {
            "symbol": sym,
            "mode": "tushare",
            "date": datetime.now(SHANGHAI).date().isoformat(),
            "question": "查看隔离模拟审计意见",
        }

        def session():
            job = store.enqueue(data, None)
            store.cancel(job["id"])
            return job["sessionId"]

        sid, other = session(), session()
        for key, strategy, owner in (("own", "甲", sid), ("other", "乙", other)):
            fill = http(
                "/portfolio/trades",
                {
                    "mode": "tushare",
                    "symbol": sym,
                    "sessionId": owner,
                    "side": "buy",
                    "date": opened.isoformat(),
                    "time": "10:15",
                    "strategy": strategy,
                    "quantity": 100,
                    "price": "9.10",
                    "fees": "1",
                },
                {"Idempotency-Key": key},
            )
            with store._write() as conn:
                conn.execute(
                    update(trade_links)
                    .where(trade_links.c.trade == fill["id"])
                    .values(recorded_at=(at - timedelta(minutes=5)).isoformat())
                )
        ann = day - timedelta(days=1)
        annual = f"{ann.year - 1}1231"
        row = {
            "ts_code": sym,
            "ann_date": ann.strftime("%Y%m%d"),
            "end_date": annual,
            "audit_result": "标准无保留意见",
            "audit_agency": "模拟审计机构",
            "audit_fees": "123",
        }
        later_row = {**row, "audit_result": "否定意见"}

        def publish(moment, raw, digest):
            version = sha256(
                json.dumps(
                    [raw], ensure_ascii=False, separators=(",", ":"), sort_keys=True
                ).encode()
            ).hexdigest()

            def read(method, symbol, from_day, to_day, request_id=None):
                return {
                    "state": "complete",
                    "symbol": symbol,
                    "from": str(from_day),
                    "to": str(to_day),
                    "source": "tushare-pro",
                    "dataset": "fina_audit",
                    "requestId": "r-" + digest,
                    "availableAt": moment.isoformat(),
                    "dataVersion": version,
                    "rows": [raw],
                    "nextCursor": None,
                }

            poll_symbol(store, sym, at=moment, read=read)
            return version

        first_version = publish(at, row, "a")

        def portfolio(**kwargs):
            return http(
                "/portfolio/disclosures?"
                + urlencode({"symbol": sym, "mode": "tushare", "strategy": "甲", **kwargs})
            )

        anchor = store.enqueue(data, None, session_id=sid)
        run = store.claim()
        self.assertEqual(run["id"], anchor["id"])
        with store._write() as conn:
            conn.execute(
                update(tasks)
                .where(tasks.c.id == run["id"])
                .values(created_at=(at + timedelta(minutes=10)).isoformat())
            )
        publish(at + timedelta(hours=2), later_row, "b")
        fresh = portfolio()
        self.assertTrue(any(r["opinion"] == "否定意见" for r in fresh["records"]), fresh)

        def call(*cases, job=run, lease=None):
            return test_session_mcp.SessionMcpTest().stdio(
                sid,
                job["id"],
                data["date"],
                console.url.removesuffix("/api/research"),
                list(cases),
                lease or job["lease"],
            )

        lookup = ("query_position_disclosures", {"strategy": "甲"})
        first, unrelated = call(lookup, ("query_position_disclosures", {"strategy": "乙"}))
        view = first["structuredContent"]
        self.assertEqual(view["records"][0]["raw"], row)
        self.assertEqual(view["records"][0]["endDate"], f"{ann.year - 1}-12-31")
        self.assertEqual((view["coverage"]["dataVersion"], view["quantity"]), (first_version, 100))
        self.assertEqual(
            (unrelated["structuredContent"]["records"], unrelated["structuredContent"]["cycleId"]),
            ([], None),
        )
        self.assertTrue(call(lookup, lease="invalid")[0]["isError"])
        old = portfolio(knownAt=(at + timedelta(minutes=10)).isoformat())
        self.assertEqual(old["records"], view["records"])
        self.assertEqual(portfolio(mode="offline")["records"], [])
        lease = {"X-Research-Run-Lease": run["lease"]}
        for account, extra in (
            (sid, {"mode": "offline"}),
            (sid, {"knownAt": datetime.now(UTC).isoformat()}),
            (other, {}),
        ):
            url = f"/sessions/{account}/archive/{run['id']}/disclosures?" + urlencode(
                {"asOf": data["date"], "strategy": "甲", **extra}
            )
            with self.subTest(account=account, extra=extra), self.assertRaises(HTTPError):
                http(url, headers=lease)
        store.finish(run["id"], run["lease"], error="模拟重试")
        store.enqueue(data, None, retry_of=run["id"])
        retry = store.claim()
        (repeated,) = call(lookup, job=retry)
        self.assertEqual(
            (repeated["structuredContent"]["knownAt"], repeated["structuredContent"]["records"]),
            (view["knownAt"], view["records"]),
        )
        self.assertTrue(call(lookup)[0]["isError"])
        upstream.assert_not_called()


@unittest.skipUnless(
    os.environ.get("RESEARCH_TEST_PG_BIN"), "Set RESEARCH_TEST_PG_BIN for isolated PostgreSQL"
)
class PostgresSessionDisclosureTest(SessionDisclosureTest):
    def setUp(self):
        work = self.enterContext(tempfile.TemporaryDirectory())
        database = self.enterContext(private_pg(work))
        self.enterContext(
            patch(
                "server.api.database_url",
                return_value=database.render_as_string(hide_password=False),
            )
        )
        self.enterContext(
            patch.dict(os.environ, RESEARCH_LOG_PATH=str(Path(work) / "console.sqlite3"))
        )
