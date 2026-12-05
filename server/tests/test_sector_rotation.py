"""Exercise industry ranking, archival corrections and the stock versus knowledge time bounds."""

import json
import os
import tempfile
import unittest
from copy import deepcopy
from datetime import datetime, timedelta
from pathlib import Path

from sqlalchemy import func, select

from market_research.frameworks.sector_rotation import definition, digest, normalize
from server import sector_rotation as sector
from server.store import Store
from server.tests.test_research_search import private_pg


class SectorRotationTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.store = Store("sqlite:///" + (self.root / "test.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.symbol = "601398.SH"
        self.instance = definition(self.symbol)
        self.start = datetime.fromisoformat("2026-12-03T18:01:00+08:00")
        self.code = "801780.SI"
        self.catalog = [{"code": f"{800000 + i}.SI", "name": f"测试行业{i}"} for i in range(30)] + [
            {"code": self.code, "name": "银行"}
        ]
        self.dates = ["2026-11-30", "2026-12-01", "2026-12-02"]

    def payload(self, pct=32):
        days = []
        for i, day in enumerate(self.dates):
            days.append(
                {
                    "date": day,
                    "pct": list(range(30)) + [pct if i == 1 else 5],
                    "close": [100 + i] * 31,
                    "amount": [1000 + i] * 31,
                    "benchmarkClose": [100, 102, 101][i],
                    "industryCodes": [self.code],
                }
            )
        return {
            "symbol": self.symbol,
            "source": "market-data-service",
            "asOf": self.dates[-1],
            "benchmark": "000300.SH",
            "sectors": deepcopy(self.catalog),
            "days": days,
        }

    def ingest(self, raw, revision=1, minutes=0, delay=0, key=None):
        at = self.start + timedelta(minutes=minutes)
        with self.store._write() as conn:
            return sector.ingest(
                conn,
                raw,
                retrieved_at=at,
                recorded_at=at + timedelta(minutes=delay),
                source_ref={
                    "kind": "market",
                    "receiptId": key or digest([f"epoch:{revision}", raw]),
                    "dataVersion": f"epoch:{revision}",
                },
                mode="tushare",
            )

    def history(self, end=None):
        return list(
            sector.publications_on(
                self.store,
                self.instance,
                end or self.dates[1],
                self.start - timedelta(days=1),
                self.start + timedelta(hours=1),
            )
        )

    def test_replay_rank_ties_knowledge_and_shared_market(self):
        raw = self.payload()
        raw["days"][1]["forward1Pct"] = 99
        frozen = self.ingest(raw, delay=1)
        self.assertEqual(self.ingest(raw, minutes=9)["availableAt"], frozen["availableAt"])
        other = deepcopy(raw)
        other.update(symbol="600000.SH")
        other["days"][1]["industryCodes"] = ["800000.SI"]
        second = self.ingest(other)
        self.assertNotEqual(second["stateId"], frozen["stateId"])
        with self.store.db.connect() as conn:
            self.assertEqual(conn.scalar(select(func.count()).select_from(sector.markets)), 1)
            self.assertEqual(sector.states(conn, self.symbol, known_at=self.start)["states"], [])
            with self.assertRaises(KeyError):
                sector.get_snapshot(conn, frozen["stateId"], known_at=self.start)
            snapshot = sector.get_snapshot(conn, frozen["stateId"], self.dates[1])
            self.assertEqual(len(snapshot["snapshot"]["rows"]), 2)
            self.assertNotIn("forward1Pct", str(snapshot))
            self.assertEqual(snapshot["summary"]["industryCode"], self.code)
            self.assertEqual(snapshot["summary"]["rank"], 1)
            self.assertAlmostEqual(snapshot["summary"]["relativePp"], 30)
            first = sector.get_snapshot(conn, frozen["stateId"], self.dates[0])["summary"]
            self.assertIsNone(first["benchmarkPct"])
            self.assertEqual(first["rank"], 26)
            page = sector.get_events(conn, frozen["stateId"], limit=1)
            self.assertEqual(page["nextAfter"], self.dates[1])
            self.assertEqual(page["events"][0]["changes"][0]["layer"], "sectorTopEntry")
            page = sector.get_events(conn, frozen["stateId"], after=page["nextAfter"], limit=1)
            self.assertEqual(page["events"][0]["changes"][0]["layer"], "sectorTopExit")
        (one,) = self.history()
        ref = one[2]
        self.assertEqual(
            sector.observation_at(self.store, self.instance, self.dates[1], one[0], source_ref=ref),
            snapshot,
        )
        with self.assertRaises(KeyError):
            sector.observation_at(
                self.store,
                self.instance,
                self.dates[1],
                one[0],
                source_ref={**ref, "dataVersion": "bad"},
            )

    def check_revisions(self):
        raw = self.payload()
        initial = self.ingest(raw)
        revised = self.ingest(self.payload(28.5), revision=3, minutes=1)
        # A delayed older release cannot supersede the newer state or create another entry.
        late = self.ingest(self.payload(10), revision=2, minutes=2)
        self.assertNotEqual(late["stateId"], revised["stateId"])
        self.assertEqual(
            sector.observation_at(
                self.store, self.instance, self.dates[1], self.start + timedelta(minutes=2)
            )["stateId"],
            revised["stateId"],
        )
        partial = self.payload()
        partial["days"][1]["pct"][0] = None
        self.ingest(partial, revision=4, minutes=3)
        tail = self.payload(10)
        self.ingest(tail, revision=5, minutes=4)
        self.ingest(raw, revision=6, minutes=5)
        self.assertEqual(
            [item[1]["operation"] for item in self.history()],
            ["confirmed", "revised", "withdrawn", "confirmed"],
        )
        # A left-edge date has no predecessor. Its unchanged rank cannot retract an event.
        later = self.payload()
        later["days"] = later["days"][1:]
        self.ingest(later, revision=7, minutes=6)
        self.assertEqual(len(self.history()), 4)
        corrupt = self.payload(0)
        corrupt["days"] = corrupt["days"][1:]
        with self.assertRaises(ValueError):
            self.ingest(corrupt, revision=3, minutes=7)
        with self.store.db.connect() as conn:
            self.assertEqual(
                sector.get_snapshot(conn, initial["stateId"], self.dates[1])["summary"]["rank"], 1
            )

    def test_revisions(self):
        self.check_revisions()
        with self.assertRaisesRegex(ValueError, "摘要"):
            self.ingest(self.payload(), key="invalid")

    def test_installed_icbc_source_window(self):
        from server.sector_rotation_sync import collect

        base = Path(__file__).resolve().parents[2] / ".research/cockpit-validation"
        capture = base / "icbc-sector-2026-12-02.json"
        if not capture.is_file():
            self.skipTest("本机尚未安装工商银行 V13 行业轮动验收样本")
        doc = json.loads(capture.read_text(encoding="utf-8"))
        reads = iter(doc["reads"])

        def read(endpoint, params):
            receipt = next(reads)
            self.assertEqual((endpoint, params), (receipt["api"], receipt["params"]))
            return receipt["response"]

        payload, ref = collect(self.symbol, datetime.fromisoformat("2026-12-02").date(), read)
        self.assertIsNone(next(reads, None))
        self.assertEqual(payload, doc["payload"])
        self.assertEqual(ref, doc["sourceRef"])
        self.assertEqual(ref["receiptId"], digest([ref["dataVersion"], payload]))
        at = datetime.fromisoformat(doc["retrieved"])
        with self.store._write() as conn:
            s = sector.ingest(
                conn,
                payload,
                retrieved_at=at,
                recorded_at=at + timedelta(seconds=1),
                source_ref=ref,
                mode="tushare",
            )
            h = s["summary"]
            self.assertEqual(
                (h["industryCode"], h["rank"], h["rankedCount"], h["sessionCount"]),
                ("801780.SI", 26, 31, 11),
            )
            self.assertEqual(h["industryPct"], -0.44)
            self.assertAlmostEqual(h["relativePp"], -0.2887164451)
            self.assertFalse(sector.states(conn, self.symbol, known_at=at)["states"])
            events = sector.get_events(conn, s["stateId"])["events"]
            self.assertEqual(
                [(x["day"], x["changes"][0]["layer"]) for x in events],
                [
                    ("2026-11-19", "sectorTopEntry"),
                    ("2026-11-23", "sectorTopExit"),
                    ("2026-11-25", "sectorTopEntry"),
                    ("2026-11-26", "sectorTopExit"),
                ],
            )

    @unittest.skipUnless(
        os.getenv("RESEARCH_TEST_PG_BIN"), "set RESEARCH_TEST_PG_BIN for a private PostgreSQL"
    )
    def test_postgres_revisions(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.store = Store(self.enterContext(private_pg(folder)))
        self.addCleanup(self.store.db.dispose)
        self.check_revisions()

    def test_unknown_membership_and_incomplete_rank_do_not_trigger(self):
        raw = self.payload()
        raw["days"][0]["industryCodes"] = []
        raw["days"][1]["industryCodes"] = [self.code, "800000.SI"]
        raw["days"][2]["pct"][0] = None
        raw["days"][1]["benchmarkClose"] = None
        frozen = self.ingest(raw)
        rows = frozen["snapshot"]["rows"]
        self.assertEqual(
            [r["coverage"] for r in rows], ["membership_missing", "membership_ambiguous", "partial"]
        )
        self.assertTrue(all(r["rank"] is None for r in rows))
        self.assertIsNone(rows[-1]["relativePp"])
        self.assertEqual(rows[-1]["industryPct"], 5)
        self.assertEqual(self.history(), [])
        raw["sectors"].pop()
        with self.assertRaises(ValueError):
            normalize(raw)
