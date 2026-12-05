"""Position exit monitoring through actual archived Turtle transitions and an isolated portfolio."""

import json
import os
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select, update

from market_research import data
from market_research.frameworks import registry
from server import (
    framework_instances as instance,
    position_exit as exits,
    position_monitor as monitor,
    position_risk as risk,
)
from server.market_collection import SHANGHAI
from server.portfolio import Fill, fills, record_fill
from server.store import Store
from server.tests.test_research_search import private_pg


class PositionExitTests(unittest.TestCase):
    symbol = "601398.SH"
    strategy = "独立海龟仓"

    def setUp(self):
        self.folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.dict(os.environ, RESEARCH_MARKET_EXPERIMENT_DIR=str(self.folder)))
        self.days = []
        day = date(2025, 9, 1)
        while len(self.days) < 28:
            if day.weekday() < 5:
                self.days.append(day)
            day += timedelta(days=1)
        self.day = self.days[23]
        self.now = datetime.combine(self.day, time(10), SHANGHAI)
        self.enterContext(patch.object(risk, "_now", side_effect=lambda: self.now))
        self.enterContext(
            patch("server.portfolio_sessions.utc_stamp", side_effect=lambda: risk._stamp(self.now))
        )

    def publish(
        self, name, until, received, *, exit_price=11, next_price=10, source="local-fixture"
    ):
        days = self.days[: until + 1]
        tables = {k: [] for k in ("trade_cal", "daily", "adj_factor", "suspend_d")}
        day = days[0]
        while day <= days[-1]:
            key = day.strftime("%Y%m%d")
            tables["trade_cal"].append(
                {"exchange": "SSE", "cal_date": key, "is_open": int(day in days)}
            )
            if day in days:
                i = days.index(day)
                price = {20: 12, 21: 14, 22: 17, 23: exit_price, 24: next_price}.get(i, 10)
                base = {"ts_code": self.symbol, "trade_date": key}
                tables["daily"].append(
                    {
                        **base,
                        "open": price,
                        "close": price,
                        "high": price + 1,
                        "low": price - 1,
                        "vol": 123,
                    }
                )
                tables["adj_factor"].append({**base, "adj_factor": 2})
            day += timedelta(days=1)
        path = self.folder / name / "snapshot.json"
        version = data.write_snapshot(
            path, self.symbol, days[0], days[-1], source, tables
        ).metadata["data_version"]
        packet = json.loads(path.read_bytes())
        packet["retrieved_at"] = received.isoformat()
        path.write_text(json.dumps(packet), encoding="utf-8")
        return version

    def setup_store(self, url):
        self.store = Store(url)
        self.addCleanup(self.store.db.dispose)
        self.req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))
        self.time_seed = datetime.combine(self.days[22], time(15, 5), SHANGHAI)
        version = self.publish("seed", 22, self.time_seed)
        s = next(
            x
            for x in registry.get("turtle").states(self.symbol)["states"]
            if x["dataVersion"] == version and x["variant"] == "20-10"
        )
        self.item = instance.configure(
            self.symbol,
            instance.InstanceInput(samplingPeriod="1d", frameworkId="turtle", stateId=s["stateId"]),
            self.req,
        )
        with self.store._write() as conn:
            conn.execute(
                update(instance.instance_changes).values(recorded_at=risk._stamp(self.time_seed))
            )
        self.open = self.fill("buy")

    def fill(self, key, strategy=None, side="buy", session=None):
        return record_fill(
            self.store,
            key,
            Fill(
                mode="offline",
                symbol=self.symbol,
                strategy=strategy or self.strategy,
                side=side,
                quantity=100,
                price="8.20",
                fees="0",
                date=self.now.date(),
                time=self.now.strftime("%H:%M:%S"),
                sessionId=session,
            ),
        )

    def read(self, strategy=None, **params):
        with self.store.db.connect() as conn:
            return exits.read_exit(
                conn, "offline", self.symbol, strategy or self.strategy, **params
            )

    def save(self, key, token, condition="protective_stop", strategy=None, store=None, **extra):
        body = exits.ExitInput(
            expectedRevision=token,
            instanceId=self.item["instanceId"] if condition else None,
            condition=condition,
            reason="人工核验退出逻辑",
            **extra,
        )
        with (store or self.store)._write() as conn:
            return exits.set_exit(
                conn, "offline", self.symbol, strategy or self.strategy, body, key
            )

    def tick(self, value, expected=None):
        self.now = value
        if expected:
            quote = {
                "taskId": "task",
                "evidence": "e1",
                "date": expected,
                "price": 8,
                "source": "stored",
                "expectedCloseDate": expected,
            }
        else:
            quote = None
        with patch.object(monitor, "marks", return_value={self.symbol: quote} if quote else {}):
            monitor.evaluate(self.store, "offline", self.symbol, at=self.now)
            self.assertIsNone(monitor.evaluate(self.store, "offline", self.symbol, at=self.now))
        return self.read()

    def test_sqlite(self):
        self.exercise("sqlite:///" + (self.folder / "positions.db").as_posix())

    def test_manual_reason_or_verified_report(self):
        body = {"instanceId": "a" * 64, "condition": "turtle_exit", "expectedRevision": "b" * 64}
        with self.assertRaises(ValidationError):
            exits.ExitInput(**body, reason="   ")
        sourced = exits.ExitInput(
            **body, sourceRunId="10000000-0000-4000-b000-000000000001", sourceEvidenceId="e2"
        )
        self.assertEqual(sourced.reason, "")
        with self.assertRaises(ValidationError):
            exits.ExitInput(**{**sourced.model_dump(), "instanceId": None, "condition": None})

    @unittest.skipUnless(
        os.environ.get("RESEARCH_TEST_PG_BIN"), "requires a private PostgreSQL cluster"
    )
    def test_postgres(self):
        self.exercise(self.enterContext(private_pg(str(self.folder))))

    def exercise(self, url):
        self.setup_store(url)
        before = self.read()
        self.assertEqual([r["instanceId"] for r in before["choices"]], [self.item["instanceId"]])
        with self.store.db.connect() as conn:
            self.assertEqual(
                exits.read_exit(conn, "tushare", self.symbol, self.strategy)["choices"], []
            )
        rule = self.save("one", before["revision"])
        self.assertEqual(self.save("one", before["revision"]), rule)
        with self.assertRaises(HTTPException):
            self.save("one", before["revision"], "channel_exit")
        with self.assertRaises(HTTPException):
            self.save("stale", before["revision"])
        self.fill("other", strategy="通道仓")
        self.save("channel", self.read("通道仓")["revision"], "channel_exit", "通道仓")

        def when(minute):
            return datetime.combine(self.day, time(15, minute), SHANGHAI)

        # Archive revisions exist on disk before polling, yet each is visible only at its own research timestamp.
        first = self.publish("exit", 23, when(2))
        revised = self.publish("revised", 23, when(4), exit_price=10.5)
        self.publish("withdrawn", 23, when(6), exit_price=17)
        self.publish("restored", 23, when(8))
        self.assertEqual(self.tick(when(1))["state"], "stale_evidence")
        hit = self.tick(when(3))
        self.assertEqual((hit["state"], self.read("通道仓")["state"]), ("matched", "no_match"))
        original = hit["lastEvaluation"]["activeAlertId"]
        self.assertTrue(original)
        event_row = next(r for r in hit["history"] if r["type"] == "alert")
        self.assertEqual(event_row["quantity"], 100)
        self.assertEqual(event_row["event"]["sourceRef"]["dataVersion"], first)
        self.assertEqual(event_row["observation"]["summary"]["units"], 0)
        rule = self.save("same-semantic", rule["revision"])
        self.assertEqual(self.read()["lastEvaluation"]["activeAlertId"], original)
        revised_check = self.tick(when(5))["lastEvaluation"]
        self.assertEqual(
            (revised_check["activeAlertId"], revised_check["event"]["sourceRef"]["dataVersion"]),
            (original, revised),
        )
        removed = self.tick(when(7))
        self.assertEqual(
            (removed["state"], removed["lastEvaluation"]["relatedAlertId"]), ("withdrawn", original)
        )
        self.assertIsNone(removed["lastEvaluation"]["activeAlertId"])
        restored = self.tick(when(9))
        self.assertEqual(restored["lastEvaluation"]["activeAlertId"], original)
        self.assertEqual(sum(r["type"] == "alert" for r in restored["history"]), 1)
        self.assertEqual(self.read(known_at=when(3))["state"], "matched")
        self.assertEqual(self.read(session_id="other")["history"], [])
        self.assertEqual(self.read(limit=2)["nextOffset"], 2)
        self.assertEqual(self.read(limit=2, offset=2)["history"], restored["history"][2:4])
        with self.store.db.connect() as conn:
            (item,) = exits.exit_overview(
                conn,
                "offline",
                self.day,
                self.now,
                [{"symbol": self.symbol, "strategy": self.strategy, "quantity": 100}],
            )
            self.assertEqual(
                (item["kind"], item["alertId"], item["at"]),
                ("dynamic_exit_matched", original, event_row["checkedAt"]),
            )
            self.assertEqual(conn.scalar(select(func.count()).select_from(fills)), 2)
        other = Store(url)
        self.addCleanup(other.db.dispose)

        def race(i):
            try:
                return self.save(
                    "race" + str(i),
                    rule["revision"],
                    ("channel_exit", "turtle_exit")[i],
                    store=(other, self.store)[i],
                )
            except HTTPException as exc:
                return exc.status_code

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(race, (0, 1)))
        self.assertIn(409, results)
        self.assertEqual(sum(isinstance(v, dict) for v in results), 1)
        self.save("clear", self.read()["revision"], None)
        self.assertEqual(self.read()["state"], "cleared")
        self.now = datetime.combine(self.days[24], time(10), SHANGHAI)
        self.fill("sale", side="sell", session=self.open["sessionId"])
        self.assertEqual(self.read()["state"], "no_position")
        self.fill("reopen")
        self.assertEqual(self.read()["state"], "unconfigured")
        self.assertNotEqual(self.read()["revision"], before["revision"])
        self.assertEqual(self.read(session_id=self.open["sessionId"])["history"], [])

    def test_cross_day_recovery_and_late_publications(self):
        self.setup_store("sqlite:///" + (self.folder / "catchup.db").as_posix())
        self.save("watch", self.read()["revision"])
        pub = datetime.combine(self.day, time(15, 5), SHANGHAI)
        self.publish("first", 23, pub)
        later = datetime.combine(self.days[24], time(9), SHANGHAI)
        recovered = self.tick(later, self.day.isoformat())
        self.assertEqual(recovered["state"], "matched")
        first = next(r for r in recovered["history"] if r["type"] == "alert")
        self.assertEqual(first["event"]["tradeDate"], self.day.isoformat())
        self.assertTrue(
            risk._instant(first["checkedAt"]) > risk._instant(first["event"]["knownAt"])
        )
        self.assertEqual(self.tick(later.replace(hour=16))["state"], "stale_evidence")
        # Next-day restatements retract the existing event, retaining the original alarm in its own record.
        revised = later.replace(hour=16, minute=1)
        self.publish("next-day-correction", 24, revised, exit_price=17, next_price=17)
        record = self.tick(revised + timedelta(minutes=1))
        self.assertEqual(record["state"], "withdrawn")
        self.assertTrue(
            any(
                r["event"] and r["event"]["operation"] == "withdrawn"
                for r in record["history"]
                if r["type"] == "evaluation"
            )
        )
        self.assertEqual(sum(r["type"] == "alert" for r in record["history"]), 1)

    def test_missing_publications_disablement_and_retry(self):
        self.setup_store("sqlite:///" + (self.folder / "gaps.db").as_posix())
        # No exit rule means the portfolio polling loop never enters the framework archive.
        with patch("server.framework_signals.scan", side_effect=AssertionError("unexpected scan")):
            self.tick(self.now + timedelta(minutes=1))
        self.save("watch", self.read()["revision"])
        end = datetime.combine(self.day, time(16), SHANGHAI)
        self.assertEqual(self.tick(end)["state"], "stale_evidence")
        next_day = datetime.combine(self.days[24], time(15, 5), SHANGHAI)
        # The next-day consolidation contains yesterday's exit for the first time.
        self.publish("late", 24, next_day)
        with patch("server.framework_signals.scan", side_effect=OSError("archive unavailable")):
            failed = self.tick(next_day + timedelta(minutes=1))
        self.assertEqual(failed["state"], "failed")
        self.assertEqual(risk._instant(failed["lastEvaluation"]["scanThrough"]), end)
        recovered = self.tick(next_day + timedelta(minutes=2))
        self.assertEqual(recovered["state"], "stale_evidence")
        self.assertEqual(recovered["lastEvaluation"]["unverifiedDays"], [self.day.isoformat()])
        self.assertFalse(any(r["type"] == "alert" for r in recovered["history"]))
        later = next_day + timedelta(minutes=3)
        with self.store._write() as conn:
            conn.execute(
                update(instance.instances)
                .where(instance.instances.c.id == self.item["instanceId"])
                .values(enabled=False)
            )
            conn.execute(
                instance.instance_changes.insert().values(
                    instance=self.item["instanceId"], enabled=False, recorded_at=risk._stamp(later)
                )
            )
        unavailable = self.tick(later)
        self.assertEqual((unavailable["state"], unavailable["choices"]), ("failed", []))
        self.assertEqual(len(self.read(known_at=next_day)["choices"]), 1)
        with self.assertRaises(HTTPException):
            self.save("disabled", unavailable["revision"])
