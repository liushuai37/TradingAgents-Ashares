from contextlib import closing
from datetime import date, datetime, timedelta
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from fastapi import HTTPException

from market_research import data
from market_research.frameworks import registry
from server import automatic_research, framework_instances, framework_signals, research_frameworks
from server.research_cycles import _framework_day
from server.store import Store


class PriceEvidenceTests(unittest.TestCase):
    stock = "601398.SH"

    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.dir = Path(directory.name)
        env = patch.dict(os.environ, RESEARCH_MARKET_EXPERIMENT_DIR=directory.name)
        env.start()
        self.addCleanup(env.stop)
        self.framework = registry.get("price-evidence")
        self.start, self.end = date(2025, 10, 27), date(2025, 11, 7)
        self.acquired = "2025-11-07T07:02:00+00:00"
        self.tables = {"daily": [], "adj_factor": [], "trade_cal": [], "suspend_d": []}
        for n in range((self.end - self.start).days + 1):
            day = self.start + timedelta(days=n)
            d = day.strftime("%Y%m%d")
            open_day = day.weekday() < 5
            self.tables["trade_cal"].append({"exchange": "SSE", "cal_date": d, "is_open": int(open_day)})
            if open_day and d not in ("20251104", "20251105"):
                value = 10 + n
                self.tables["daily"].append({"ts_code":self.stock,"trade_date":d,"open":value,"high":value,
                                             "low":value,"close":value,"vol":100})
                self.tables["adj_factor"].append({"ts_code":self.stock,"trade_date":d,"adj_factor":2})
        self.tables["suspend_d"].append({"ts_code":self.stock,"trade_date":"20251104","suspend_timing":"","suspend_type":"S"})
        self.snapshot = self.dir / "snapshot.json"
        self.archive = self.dir / "experimental.sqlite"
        frozen = data.write_snapshot(self.snapshot, self.stock, self.start, self.end, "归档测试", self.tables)
        raw = json.loads(self.snapshot.read_bytes())
        raw["retrieved_at"] = self.acquired
        self.snapshot.write_text(json.dumps(raw),encoding="utf-8")
        metadata = {**frozen.metadata, "snapshot_created_at":self.acquired}
        manifest = {"format":1,"symbol":self.stock,"geometry_version":"v1","morphology_version":"m1",
                    "t1_bar":self.end.isoformat(),"data":metadata}
        with closing(sqlite3.connect(self.archive)) as db, db:
            db.execute("CREATE TABLE manifest(json TEXT)")
            db.execute("INSERT INTO manifest VALUES(?)",(json.dumps(manifest),))
        self.state, = self.framework.states(self.stock)["states"]
        self.ident = self.state["stateId"]

    def test_raw_price_calendar_window_modes_and_future_exclusion(self):
        older = self.framework.get_snapshot(self.ident, "2025-11-03")
        later = self.framework.replay(self.ident, "2025-11-07")
        self.assertEqual(older["summary"]["first"],{"date":"2025-10-28","close":11})
        self.assertEqual(older["summary"]["last"],{"date":"2025-11-03","close":17})
        self.assertTrue(older["summary"]["complete"])
        self.assertEqual(older["summary"]["missingSessions"],[])
        self.assertEqual(later["summary"]["windowStart"],"2025-11-01")
        self.assertEqual([r["status"] for r in later["snapshot"]["rows"]],["observed","suspended","missing","observed","observed"])
        self.assertEqual(later["summary"]["first"]["close"],17)
        missing_today = self.framework.replay(self.ident, "2025-11-05")
        self.assertEqual(_framework_day(missing_today,self.stock), "2025-11-03")
        self.assertEqual(later["summary"]["last"]["close"],21)
        self.assertAlmostEqual(later["summary"]["changePct"],400/17)
        self.assertFalse(later["summary"]["complete"])
        self.assertEqual(later, self.framework.get_snapshot(self.ident))
        self.assertEqual(older["dataVersion"],later["dataVersion"])
        self.assertEqual(self.framework.get_snapshot(self.ident, "2025-10-27")["summary"]["changePct"], None)
        self.assertEqual(self.framework.observe_at_or_before(self.ident, "2025-11-02")["asOf"], "2025-10-31")
        with self.assertRaises(KeyError):
            self.framework.replay(self.ident, "2025-11-02")
        with self.assertRaises(ValueError):
            self.framework.get_snapshot(self.ident, "2099-11-07")
        with self.assertRaises(KeyError):
            self.framework.observe_at_or_before(self.ident, "2025-10-01")

    def test_knowledge_time_instance_configuration_capture_and_trigger_capabilities(self):
        url = "sqlite:///" + (self.dir / "console.db").as_posix()
        store = Store(url)
        self.addCleanup(store.db.dispose)
        request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))
        definition = framework_instances.InstanceInput(samplingPeriod="1d",stateId=self.ident,frameworkId="price-evidence")
        item = framework_instances.configure(self.stock,definition,request)
        self.assertEqual(item,framework_instances.configure(self.stock,definition,request))
        self.assertEqual(item["operations"],["getSnapshot","replay"])
        day = date.fromisoformat("2025-11-07")
        acquired = datetime.fromisoformat(self.acquired)
        with self.assertRaises(KeyError):
            framework_signals.observation_at(store,item,day,acquired - timedelta(microseconds=1))
        source = framework_signals.observation_at(store,item,day,acquired)
        self.assertEqual(source["summary"]["last"]["date"],day.isoformat())
        with self.assertRaises(KeyError):
            framework_signals.observation_at(store,item,day,acquired,source_ref={"objectId":"invented"})
        run = store.enqueue({"symbol":self.stock,"mode":"offline","date":day.isoformat(),"question":"复核行情",
                             "frameworkInstanceIds":[item["instanceId"]]}, {})
        saved = framework_instances.run_frameworks(store,run["sessionId"],run["id"])["frameworks"][0]
        self.assertEqual(saved["sourceRetrievedAt"],self.acquired)
        self.assertEqual(saved["summary"],source["summary"])
        minute = framework_instances.configure(self.stock,framework_instances.InstanceInput(samplingPeriod="1m"),request)
        def rule(trigger):
            return automatic_research.RuleInput(mode="offline",strategy="量价旁证",triggerInstanceIds=[trigger],
                                                researchInstanceIds=[item["instanceId"]])
        with self.assertRaises(HTTPException):
            automatic_research.configure(store,self.stock,rule(item["instanceId"]))
        good = automatic_research.configure(store,self.stock,rule(minute["instanceId"]))
        self.assertIn(item["instanceId"],good["researchInstanceIds"])
        with self.assertRaises(HTTPException):
            framework_instances.configure(self.stock,definition.model_copy(update={"samplingPeriod":"1m","stateId":None}),request)
        with self.assertRaises(HTTPException):
            research_frameworks.state_events("price-evidence",self.ident,day,None,10)
        self.assertEqual(research_frameworks.state_replay("price-evidence",self.ident,day)["summary"],saved["summary"])

    def test_standalone_daily_archive_keeps_identity_without_chanlun_and_rejects_damaged_prices(self):
        old = self.framework.get_snapshot(self.ident, "2025-11-07")
        self.archive.unlink()
        self.assertEqual(self.framework.get_snapshot(self.ident, "2025-11-07"),old)
        raw = json.loads(self.snapshot.read_bytes())
        raw["payload"]["tables"]["daily"][-1]["close"] = "123.5"
        self.snapshot.write_text(json.dumps(raw),encoding="utf-8")
        self.assertEqual(self.framework.states(self.stock),{"states":[]})
        with self.assertRaises(KeyError):
            self.framework.replay(old["stateId"],"2025-11-07")
