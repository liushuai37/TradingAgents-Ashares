import tempfile
import unittest
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace

from sqlalchemy import select, update

from market_research.frameworks.sector_rotation import digest
from server import automatic_research as auto, framework_instances as fw, sector_rotation
from server.research_search import SearchInput, search_history
from server.store import Store, session_runs


class SectorWorkflowTest(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store("sqlite:///" + (Path(folder) / "study.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))
        self.start = datetime.fromisoformat("2026-12-02T18:30:00+08:00")
        self.stock = "601398.SH"
        self.catalog = [{"code": f"{800000 + i}.SI", "name": f"测试行业{i}"} for i in range(30)]
        self.catalog.append({"code": "801780.SI", "name": "银行"})
        self.instance = fw.configure(
            self.stock,
            fw.InstanceInput(frameworkId="sector-rotation", samplingPeriod="1d"),
            self.request,
        )["instanceId"]

    def publish(self, revision, minute, pct):
        dates = ("2026-12-01", "2026-12-02")
        rows = [
            {
                "date": d,
                "pct": list(range(30)) + [pct if i else 0],
                "amount": [1000] * 31,
                "close": [200] * 31,
                "industryCodes": ["801780.SI"],
                "benchmarkClose": 100 + i,
            }
            for i, d in enumerate(dates)
        ]
        raw = {
            "symbol": self.stock,
            "sectors": self.catalog,
            "days": rows,
            "benchmark": "000300.SH",
            "asOf": dates[-1],
            "source": "market-data-service",
        }
        at = self.start + timedelta(minutes=minute)
        version = f"test:{revision}"
        with self.store._write() as conn:
            return sector_rotation.ingest(
                conn,
                raw,
                retrieved_at=at,
                recorded_at=at,
                source_ref={
                    "kind": "market",
                    "dataVersion": version,
                    "receiptId": digest([version, raw]),
                },
                mode="tushare",
            )

    def test_live_correction_repeat_and_late_backfill(self):
        rule = auto.configure(
            self.store,
            self.stock,
            auto.RuleInput(
                mode="offline",
                strategy="行业轮动",
                triggerInstanceIds=[self.instance],
                researchInstanceIds=[self.instance],
                dailyBudget=4,
                cooldownMinutes=0,
                triggerConditions={
                    self.instance: {
                        "kinds": ["sectorTopEntry"],
                        "operations": ["confirmed", "revised"],
                    }
                },
            ),
        )
        with self.store._write() as conn:
            conn.execute(
                update(auto.rules).values(
                    since=auto.stamp(self.start), checked=auto.stamp(self.start)
                )
            )
            conn.execute(update(fw.instance_changes).values(recorded_at=auto.stamp(self.start)))
        first = self.publish(1, 1, 32)
        self.publish(1, 2, 32)
        second = self.publish(2, 3, 28.5)
        auto.poll(self.store, self.start + timedelta(minutes=4))
        auto.poll(self.store, self.start + timedelta(minutes=5))
        self.publish(3, 24 * 60, 33)
        auto.poll(self.store, self.start + timedelta(days=1, minutes=6))
        auto.poll(self.store, self.start + timedelta(days=1, minutes=7))
        with self.store.db.connect() as conn:
            runs = conn.execute(
                select(auto.signals, session_runs.c.session_id)
                .join(session_runs, session_runs.c.task == auto.signals.c.run)
                .where(auto.signals.c.rule == rule["ruleId"])
                .order_by(auto.signals.c.known)
            ).all()
            self.assertEqual(len({r.session_id for r in runs}), 2)
            query = SearchInput(
                frameworkId="sector-rotation", symbol=self.stock, signalKind="sectorTopEntry"
            )
            self.assertEqual(
                {h["runId"] for h in search_history(conn, query)["items"]}, {r.run for r in runs}
            )
            self.assertFalse(search_history(conn, query, known_at=self.start)["items"])
        for r, expected in zip(runs, (first, second), strict=True):
            trigger = auto.run_trigger(self.store, r.session_id, r.run)
            self.assertEqual(trigger["signal"]["knownAt"], expected["availableAt"])
            headers = fw.run_frameworks(self.store, r.session_id, r.run)["frameworks"]
            self.assertEqual(headers[0]["summary"], expected["summary"])
            for source, attached in [(trigger, []), (None, headers)]:
                packet = fw.frozen_rotation(self.store, source, attached)
                self.assertEqual(packet["rows"], expected["snapshot"]["rows"])
                self.assertEqual(
                    packet["sourceRef"]["receiptId"], expected["summary"]["sourceRef"]["receiptId"]
                )
