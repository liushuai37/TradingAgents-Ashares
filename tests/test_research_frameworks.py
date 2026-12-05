"""Contracts for pinned framework reads, independent of installed licensed data."""

import hashlib
import json
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from market_research.frameworks import build_registry
from market_research.frameworks.archives import published
from market_research.frameworks.chanlun import FrozenChanlun
from market_research.frameworks.contract import FrameworkRegistry, state_identity


class FrameworkTests(unittest.TestCase):
    first = "2026-11-30"
    last = "2026-12-02"
    symbol = "601398.SH"

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.directory = Path(tmp.name)
        environment = patch.dict(os.environ, RESEARCH_MARKET_EXPERIMENT_DIR=tmp.name)
        environment.start()
        self.addCleanup(environment.stop)
        self.registry = build_registry()
        self.adapter = self.registry.get("chanlun")

    def archive(self, filename="experiment.sqlite", replay_start=None):
        manifest = {
            "format": 1, "symbol": self.symbol, "geometry_version": "test-geometry/1",
            "morphology_version": "test-morphology/1", "sampling": "1d", "t1_bar": self.last,
            "data": {"symbol": self.symbol, "actual_start": self.first, "t1": self.last,
                     "data_version": "a"*64, "adjustment": "hfq"},
            "experiments": {"A": {"actual_start": self.first, "requested_start": self.first},
                            "E": {"actual_start": self.last, "requested_start": self.last}},
            "replay": {"first_observation": replay_start or self.first},
        }
        path = self.directory / filename
        with closing(sqlite3.connect(path)) as db, db:
            db.executescript("""
                CREATE TABLE manifest(json TEXT);
                CREATE TABLE variants(name TEXT PRIMARY KEY,json TEXT);
                CREATE TABLE bars(day TEXT PRIMARY KEY,json TEXT);
                CREATE TABLE replay(day TEXT PRIMARY KEY,delta TEXT,meta TEXT);
            """)
            db.execute("INSERT INTO manifest VALUES(?)", (json.dumps(manifest),))
            for day in (self.first, self.last):
                db.execute("INSERT INTO bars VALUES(?,?)", (day, json.dumps({"date": day})))
                if day >= (replay_start or self.first):
                    change = {"put": [{"id": "s1", "phase": day}], "remove": [],
                              "changed_confirmed": [], "stable_confirmed": 0}
                    db.execute("INSERT INTO replay VALUES(?,?,?)", (day, json.dumps({"strokes": change}), "{}"))
            for variant in ("A", "E"):
                db.execute("INSERT INTO variants VALUES(?,?)", (variant, json.dumps({"strokes": [{"id":"s1","phase":self.last}]})))
        return path

    def test_identity_separates_calculation_dimensions_and_ignores_parameter_order(self):
        dimensions = dict(framework="chanlun", symbol=self.symbol, sampling="1d", t0=self.first,
                          parameters={"basis": "hfq", "period": 12}, rule_version="r1", data_version="v1")
        key = state_identity(**dimensions)
        self.assertEqual(key, state_identity(**{**dimensions, "parameters": {"period": 12, "basis": "hfq"}}))
        for field, new in {"symbol":"600000.SH", "framework":"turtle", "sampling":"1min", "t0":self.last,
                           "parameters":{"basis":"raw"}, "rule_version":"r2", "data_version":"v2"}.items():
            with self.subTest(field=field):
                self.assertNotEqual(key, state_identity(**{**dimensions, field:new}))

    def test_published_snapshot_reads_original_data_at_requested_observation(self):
        path = self.archive()
        original = hashlib.sha256(path.read_bytes()).digest()
        a, e = self.adapter.states(self.symbol)["states"]
        self.assertNotEqual(a["stateId"], e["stateId"])
        self.assertEqual(a["runId"], next(published(self.symbol))[1]["runId"])
        early = self.adapter.get_snapshot(a["stateId"], self.first)
        self.assertEqual(early["summary"]["counts"]["bars"], 1)
        self.assertEqual(early["snapshot"]["bars"], [{"date": self.first}])
        self.assertEqual(early["snapshot"]["strokes"][0]["phase"], self.first)
        self.assertIn("day="+self.first, early["viewerUrl"])
        self.assertEqual(self.adapter.replay(a["stateId"], self.first), early)
        self.assertEqual(len(self.adapter.get_snapshot(a["stateId"])["snapshot"]["bars"]), 2)
        self.assertEqual(self.adapter.get_snapshot(e["stateId"])["summary"]["counts"]["bars"], 1)
        with self.assertRaises(KeyError):
            self.adapter.get_snapshot(a["stateId"], "2026-12-01")  # no observation for this day
        with self.assertRaises(KeyError):
            self.adapter.get_snapshot(e["stateId"], self.first)
        with self.assertRaises(KeyError):
            self.adapter.get_events(e["stateId"])
        self.assertEqual(original, hashlib.sha256(path.read_bytes()).digest())

    def test_cursor_and_cutoff_use_actual_deltas_without_duplicates(self):
        self.archive()
        a = self.adapter.states()["states"][0]
        first = self.adapter.get_events(a["stateId"], limit=1)
        self.assertEqual(first["nextAfter"], self.first)
        self.assertEqual(first["events"][0]["type"], "baseline")
        self.assertEqual(first["events"][0]["layers"]["strokes"]["put"], 1)
        last = self.adapter.get_events(a["stateId"], after=first["nextAfter"], limit=1)
        self.assertEqual([item["day"] for item in last["events"]], [self.last])
        self.assertIsNone(last["nextAfter"])
        self.assertEqual(self.adapter.get_events(a["stateId"], self.first)["nextAfter"], None)
        with self.assertRaises(ValueError):
            self.adapter.get_events(a["stateId"], limit=101)
        with self.assertRaises(KeyError):
            self.adapter.get_events(a["stateId"], "2026-12-03")

    def test_selected_observations_survive_source_removal_and_retry(self):
        from types import SimpleNamespace
        from fastapi import HTTPException
        from server.framework_instances import (
            configure, set_enabled, stored_frameworks, stored_observation, InstanceInput, EnabledInput,
        )
        from server.store import Store
        from server.research_materials import catalog, read_run_materials

        path = self.archive()
        with tempfile.TemporaryDirectory() as tmp:
            store = Store("sqlite:///" + (Path(tmp) / "runs.db").as_posix())
            request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))
            try:
                a, e = self.adapter.states(self.symbol)["states"]

                def enable(state):
                    body = InstanceInput(samplingPeriod="1d", stateId=state["stateId"])
                    return configure(self.symbol, body, request)["instanceId"]

                first, last = enable(a), enable(e)
                self.assertEqual(enable(a), first)
                data = {"symbol": self.symbol, "mode": "offline", "date": "2026-12-01", "question": "回看",
                        "frameworkInstanceIds": [first]}
                with self.assertRaises(HTTPException):
                    store.enqueue({**data, "frameworkInstanceIds": [first, last]}, {})
                self.assertEqual(store.sessions(), [])
                strict_id, former_id = "reference.chanlun.frozen-observation", "skill.chan-theory"
                catalog_rows = catalog()
                # Represent a queued task from the release in which framework attachments used the specialist skill.
                with patch.dict(catalog_rows, {
                    strict_id: {**catalog_rows[strict_id], "frameworks": []},
                    former_id: {**catalog_rows[former_id], "frameworks": ["chanlun"]},
                }):
                    legacy = store.enqueue(data, {})
                def materials_for(run):
                    return {r["id"]:r for r in read_run_materials(store, run["sessionId"], run["id"])["materials"]}
                legacy_materials = materials_for(legacy)
                self.assertIn(former_id, legacy_materials)
                self.assertNotIn(strict_id, legacy_materials)
                job = store.enqueue(data, {}, key="once")
                selected = materials_for(job)
                self.assertNotIn(former_id, selected)
                for field in ("T0", "T1", "stateId", "observationId", "dataVersion", "ruleVersion", "query_framework_audit"):
                    self.assertIn(field, selected[strict_id]["content"])
                sid = job["sessionId"]
                before = stored_frameworks(sid, job["id"], request)
                self.assertEqual(before["frameworks"][0]["asOf"], self.first)
                full = stored_observation(sid, job["id"], first, request)
                self.assertEqual(full["snapshot"]["bars"], [{"date": self.first}])
                set_enabled(self.symbol, first, EnabledInput(enabled=False), request)
                path.unlink()
                self.assertEqual(store.enqueue(data, {}, key="once")["id"], job["id"])
                store.cancel(job["id"])
                retry = store.enqueue(data, {}, retry_of=job["id"])
                self.assertEqual(materials_for(retry), selected)
                store.cancel(legacy["id"])
                legacy_retry = store.enqueue(data, {}, retry_of=legacy["id"])
                self.assertEqual(materials_for(legacy_retry), legacy_materials)
                self.assertEqual(stored_frameworks(sid, retry["id"], request), before)
                self.assertEqual(stored_observation(sid, retry["id"], first, request), full)
                with self.assertRaises(HTTPException) as raised:
                    stored_frameworks("other-session", job["id"], request)
                self.assertEqual(raised.exception.status_code, 404)
            finally:
                store.db.dispose()

    def test_duplicate_publications_share_state_and_expose_longest_replay(self):
        self.archive()
        first_state = self.adapter.states()["states"][0]
        self.archive("smaller.sqlite", replay_start=self.last)
        self.assertEqual(len(list(published(self.symbol))), 2)
        states = self.adapter.states()["states"]
        self.assertEqual(len(states), 2)
        self.assertEqual(first_state, states[0])
        self.assertEqual(self.adapter.get_snapshot(first_state["stateId"], self.first)["asOf"], self.first)

    def test_static_registry_and_empty_or_invalid_archives(self):
        other = self.directory / "unpublished.sqlite"
        other.write_bytes(b"not a database")
        self.assertEqual(self.adapter.states(self.symbol), {"states":[]})
        definition, prices, turtle, dragon, sector = self.registry.catalog()["frameworks"]
        self.assertEqual((sector["id"], sector["samplingPeriods"]), ("sector-rotation", ["1d"]))
        self.assertEqual((dragon["id"], dragon["samplingPeriods"]), ("dragon-tiger", ["disclosure"]))
        self.assertEqual((turtle["id"],turtle["operations"]),("turtle",["getSnapshot","getEvents","replay"]))
        self.assertEqual(definition["id"], "chanlun")
        self.assertEqual((prices["id"], prices["operations"]), ("price-evidence", ["getSnapshot","replay"]))
        self.assertNotIn("update", definition["operations"])
        with self.assertRaises(ValueError):
            FrameworkRegistry([self.adapter, FrozenChanlun()])
        with self.assertRaises(KeyError):
            self.registry.get("unknown")
        with self.assertRaises(KeyError):
            self.adapter.get_snapshot("x"*64)
