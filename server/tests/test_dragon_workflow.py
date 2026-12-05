import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

from fastapi import HTTPException
from sqlalchemy import select, update

from server import automatic_research as auto, dragon_disclosures as source, framework_instances as frameworks
from server.framework_signals import observation_at
from server.research_search import SearchInput, search_history
from server.store import Store, session_runs


class DragonWorkflowTest(unittest.TestCase):
    def setUp(self):
        tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store("sqlite:///" + (Path(tmp) / "console.sqlite").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))
        self.symbol, self.day = "601398.SH", date(2026, 12, 2)
        self.start = datetime(2026, 12, 2, 8, tzinfo=timezone.utc)
        self.instance = frameworks.configure(self.symbol, frameworks.InstanceInput(
            frameworkId="dragon-tiger", samplingPeriod="disclosure"), self.request)
        self.ident = self.instance["instanceId"]

    def publish(self, key, minute, amount=None):
        at = self.start + timedelta(minutes=minute)
        payload = {"symbol": self.symbol, "source": "test-desk", "asOf": self.day.isoformat(),
                   "tradingDays": ["2026-12-01", self.day.isoformat()], "missingSeatDays": [],
                   "seats": [] if amount is None else [{"ts_code":self.symbol,"trade_date":"20261202","side":"0",
                       "exalter":"冻结席位","reason":"测试上榜原因","buy":amount}],
                   "disclosures": [] if amount is None else [{"ts_code": self.symbol, "trade_date": "20261202",
                       "l_buy": amount, "l_sell": "0", "net_amount": amount, "reason": "测试上榜原因"}]}
        with self.store._write() as conn:
            return source.ingest(conn, payload, retrieved_at=at, recorded_at=at + timedelta(seconds=2),
                                 source_ref={"kind": "market", "receiptId": key}, mode="tushare")

    def test_listed_and_revised_open_separate_sessions_with_original_knowledge(self):
        with self.assertRaises(KeyError):
            observation_at(self.store, self.instance, self.day, self.start)
        with self.assertRaises(HTTPException):
            frameworks.configure(self.symbol, frameworks.InstanceInput(frameworkId="dragon-tiger", samplingPeriod="1d"),
                                 self.request)
        rule = auto.configure(self.store, self.symbol, auto.RuleInput(mode="offline", strategy="披露复核",
            triggerInstanceIds=[self.ident], researchInstanceIds=[self.ident], cooldownMinutes=0, dailyBudget=5,
            triggerConditions={self.ident: {"kinds": ["dragonListing"], "operations": ["confirmed", "revised"]}}))
        with self.store._write() as conn:
            conn.execute(update(auto.rules).values(since=auto.stamp(self.start), checked=auto.stamp(self.start)))
            conn.execute(update(frameworks.instance_changes).values(recorded_at=auto.stamp(self.start)))
        first = self.publish("first", 1, "150.00")
        same = self.publish("same-list", 2, "150.00")
        self.assertEqual(same["dataVersion"], first["dataVersion"])
        revised = self.publish("corrected", 3, "187.40")
        for _ in range(2):
            auto.poll(self.store, self.start + timedelta(minutes=4))
        with self.store.db.connect() as conn:
            rows = conn.execute(select(auto.signals, session_runs.c.session_id)
                .join(session_runs, session_runs.c.task == auto.signals.c.run)
                .where(auto.signals.c.rule == rule["ruleId"]).order_by(auto.signals.c.known)).all()
        self.assertEqual(len({r.session_id for r in rows}), 2)
        with self.store.db.connect() as conn:
            filters = SearchInput(symbol=self.symbol, signalKind="dragonListing", frameworkId="dragon-tiger")
            matches = search_history(conn, filters)["items"]
            self.assertEqual({v["runId"] for v in matches}, {r.run for r in rows})
            for match in matches:
                self.assertEqual(len(match["signals"]), 1)
            self.assertFalse(search_history(conn, filters, known_at=self.start)["items"])
        for r, expected, operation in zip(rows, (first, revised), ("confirmed", "revised"), strict=True):
            ctx = auto.run_trigger(self.store, r.session_id, r.run)
            self.assertEqual((ctx["signal"]["operation"], ctx["signal"]["knownAt"]),
                             (operation, expected["availableAt"]))
            self.assertEqual(ctx["signal"]["sourceRef"]["runId"], expected["runId"])
            funds = next(v for v in ctx["dimensions"] if v["dimension"] == "funds")
            self.assertEqual(funds["sources"][0]["observationId"], ctx["sourceObservationId"])
            freeze = frameworks.stored_observation(r.session_id, r.run, self.ident, self.request)
            self.assertEqual(freeze["summary"], expected["summary"])
            self.assertEqual(freeze["snapshot"]["raw"], expected["snapshot"]["raw"])
            for headers in ([], frameworks.run_frameworks(self.store,r.session_id,r.run)["frameworks"]):
                packet = frameworks.frozen_disclosure(self.store, ctx, headers)
                self.assertEqual(packet["observationId"], ctx["sourceObservationId"])
                self.assertEqual(packet["raw"]["seats"][0], expected["snapshot"]["raw"]["seats"][0])
        self.publish("withdrawn", 5)
        auto.poll(self.store, self.start + timedelta(minutes=6))
        with self.store.db.connect() as conn:
            withdrawn = conn.execute(select(auto.signals).where(auto.signals.c.status == "withdrawn")).one()
        self.assertIsNone(withdrawn.run)
        self.assertEqual(withdrawn.context["signal"]["before"]["id"], "list-2026-12-02")
