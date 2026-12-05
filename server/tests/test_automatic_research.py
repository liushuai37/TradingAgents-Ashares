from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import insert, select, update
from server import automatic_research as auto
from server.framework_instances import instance_changes, instances, observations
from server.research_materials import read_run_materials
from server.store import Store


class AutomaticResearchTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = Store("sqlite:///" + (Path(tmp.name) / "console.db").as_posix())
        self.addCleanup(self.store.db.dispose)
        self.symbol = "601398.SH"
        self.start = datetime(2026, 12, 2, 2, tzinfo=timezone.utc)
        self.day = self.start.date()
        self.a, self.b, self.c = (key * 64 for key in ("a", "b", "c"))
        with self.store._write() as conn:
            for ident in (self.a, self.b, self.c):
                conn.execute(insert(instances).values(id=ident, symbol=self.symbol, enabled=True,
                    definition={"symbol": self.symbol, "samplingPeriod": "1m", "frameworkId": "chanlun"}))
                conn.execute(insert(instance_changes).values(instance=ident, enabled=True, recorded_at=auto.stamp(self.start)))
        self.body = auto.RuleInput(mode="offline", strategy="独立策略", triggerInstanceIds=[self.a],
                        researchInstanceIds=[self.b, self.c], cooldownMinutes=0, dailyBudget=2, notify=True)
        self.rule = auto.configure(self.store, self.symbol, self.body)
        with self.store._write() as conn:
            conn.execute(update(auto.rules).values(since=auto.stamp(self.start), checked=auto.stamp(self.start)))
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))

    def change(self, number, minute, operation="confirmed", **values):
        when = self.start + timedelta(minutes=minute)
        return {"eventId": f"{number:064x}", "instanceId": self.a, "symbol": self.symbol,
                "tradeDate": self.day.isoformat(), "knownAt": auto.stamp(when), "confirmedAt": auto.stamp(when),
                "kind": "strokes", "operation": operation,
                "sourceRef": {"objectId": str(number), "dataVersion": str(number), "generation": 1, "stateId": self.a},
                "triggerEligible": True, "historicalReplay": False, **values}

    def state(self, store, instance, day, through, *, source_ref):
        if instance["instanceId"] == self.c:
            raise KeyError("unavailable")
        if instance["instanceId"] == self.a:
            self.assertEqual(source_ref["stateId"], self.a)
            version = source_ref["dataVersion"]
        else:
            self.assertIsNone(source_ref)
            version = auto.stamp(through)
        return {"frameworkId": "chanlun", "symbol": self.symbol, "samplingPeriod": "1m", "stateId": instance["instanceId"],
                "t0": day.isoformat(), "asOf": day.isoformat(), "ruleVersion": "test",
                "dataVersion": version, "layers": {"strokes": [{"id": "s-" + version}]}, "summary": {"counts": {"bars": 10}}}

    def run_scan(self, entries, minute=10, concurrent=False):
        def scan(store, instance, day, after, through):
            return [e for e in entries if after < datetime.fromisoformat(e["knownAt"]) <= through]
        with patch("server.framework_signals.scan", side_effect=scan), patch("server.framework_signals.observation_at", side_effect=self.state):
            now = self.start + timedelta(minutes=minute)
            if concurrent:
                with ThreadPoolExecutor(max_workers=3) as pool:
                    list(pool.map(lambda _: auto.poll(self.store, now), range(3)))
            else:
                auto.poll(self.store, now)

    def view(self):
        return auto.dashboard(self.symbol, "offline", self.request)

    def test_distinct_signals_get_new_sessions_and_duplicate_delivery_preserves_evidence(self):
        old = self.store.enqueue({"symbol": self.symbol, "mode": "offline", "date": str(self.day), "question": "人工研究"}, {})
        one, two, three = (self.change(i, i) for i in range(1, 4))
        self.run_scan([one, one, two, three], concurrent=True)
        view = self.view()
        self.assertEqual(len(view["events"]), 3)
        accepted = [e for e in view["events"] if e["runId"]]
        self.assertEqual(len(accepted), 2)
        self.assertEqual(len({e["sessionId"] for e in accepted} | {old["sessionId"]}), 3)
        self.assertEqual(sum(e["status"] == "budget" for e in view["events"]), 1)
        for event in accepted:
            run, sid = event["runId"], event["sessionId"]
            frozen_ids = {m["id"] for m in read_run_materials(self.store, sid, run)["materials"]}
            self.assertIn("reference.chanlun.frozen-observation", frozen_ids)
            self.assertNotIn("skill.chan-theory", frozen_ids)
            self.assertEqual(self.store.session(sid)["source"], "AUTO_SIGNAL")
            self.assertEqual(self.store.task(run)["input"]["frameworkInstanceIds"], [self.b])
            trigger = auto.run_trigger(self.store, sid, run)
            self.assertEqual(trigger["id"], event["id"])
            self.assertRegex(trigger["sourceObservationId"], "^[a-f0-9]{64}$")
            frozen = auto.trigger_observation(sid, run, self.request)
            version = trigger["signal"]["sourceRef"]["dataVersion"]
            self.assertEqual((frozen["stateId"], frozen["dataVersion"], frozen["layers"]["strokes"][0]["id"]),
                             (self.a, version, "s-" + version))
            with self.assertRaises(HTTPException):
                auto.trigger_observation(old["sessionId"], run, self.request)
            self.assertEqual([(i["instanceId"],i["status"],i["triggered"]) for i in trigger["frameworks"]],
                             [(self.b,"captured",False),(self.c,"missing",False)])
            self.assertEqual(len(trigger["dimensions"]), 6)
            self.assertTrue(all(x["status"] == "missing" for x in trigger["dimensions"]))
            with self.assertRaises(HTTPException):
                auto.run_trigger(self.store, old["sessionId"], run)
        first = accepted[0]
        self.store.cancel(first["runId"])
        original = self.store.task(first["runId"])
        retry = self.store.enqueue(original["input"], original["config"], retry_of=original["id"])
        self.assertEqual(auto.run_trigger(self.store,retry["sessionId"],retry["id"])["id"], first["id"])
        self.assertEqual(auto.trigger_observation(retry["sessionId"], retry["id"], self.request),
                         auto.trigger_observation(first["sessionId"], first["runId"], self.request))
        history = next(e for e in self.view()["events"] if e["id"] == first["id"])
        self.assertEqual((history["initialRunId"], history["runId"]), (original["id"], retry["id"]))
        self.assertEqual(history["notificationStatus"], first["notificationStatus"])
        self.assertEqual(len(self.store.sessions()), 3)

    def test_same_release_shares_packed_trigger_and_research_observation(self):
        with self.store._write() as conn:
            conn.execute(update(auto.rules).values(config={**self.body.model_dump(), "researchInstanceIds": [self.a]}))
        first, second = self.change(1, 1), self.change(2, 1)
        second["sourceRef"] = {**first["sourceRef"], "objectId": "different", "eventSeq": 99}
        with patch.object(auto, "pack_observation", wraps=auto.pack_observation) as pack:
            self.run_scan([first, second])
        self.assertEqual(pack.call_count, 1)
        sample, other = self.view()["events"]
        rid, sid = sample["runId"], sample["sessionId"]
        trigger = auto.run_trigger(self.store, sid, rid)
        digest = trigger["sourceObservationId"]
        self.assertEqual(digest, trigger["frameworks"][0]["observationId"])
        self.assertEqual(digest, auto.run_trigger(self.store, other["sessionId"], other["runId"])["sourceObservationId"])
        with self.store._write() as conn:
            conn.execute(update(observations).where(observations.c.id == digest).values(payload=b"corrupt"))
        with self.assertRaises(HTTPException) as caught:
            auto.trigger_observation(sid, rid, self.request)
        self.assertEqual(caught.exception.status_code, 409)

    def test_missing_trigger_version_records_status_without_launching(self):
        source = self.change(1, 1)
        with patch.object(self, "state", side_effect=KeyError("temporarily unavailable")):
            self.run_scan([source])
        event, = self.view()["events"]
        self.assertEqual((event["status"], event["runId"]), ("source_missing", None))
        self.assertEqual(self.store.sessions(), [])

    def test_retraction_prevents_pending_job_and_replay_cannot_start_a_run(self):
        one = self.change(1, 1)
        withdrawn = self.change(2, 2, "withdrawn", sourceRef=one["sourceRef"])
        self.run_scan([one, withdrawn, self.change(3, 4, historicalReplay=True, triggerEligible=False)])
        self.assertEqual({e["status"] for e in self.view()["events"]}, {"invalidated","withdrawn"})
        self.assertEqual(self.store.sessions(), [])
        self.assertEqual(auto.configure(self.store, self.symbol, self.body)["ruleId"], self.rule["ruleId"])
        auto.change_rule(self.symbol,self.rule["ruleId"],auto.Toggle(enabled=False),self.request)
        self.assertFalse(self.view()["rules"][0]["enabled"])

    def test_cooldown_and_session_scope(self):
        with self.store._write() as conn:
            conn.execute(update(auto.rules).values(config={**self.body.model_dump(),"cooldownMinutes":30}))
        self.run_scan([self.change(1,1),self.change(2,2)])
        self.assertEqual({e["status"] for e in self.view()["events"]}, {"queued","cooldown"})
        self.assertEqual(auto.dashboard(self.symbol,"tushare",self.request)["events"], [])
        with self.assertRaises(HTTPException):
            auto.configure(self.store,"000001.SZ",self.body)
        with self.store.db.connect() as conn:
            accepted = conn.execute(select(auto.signals).where(auto.signals.c.run.is_not(None))).one()
        job = self.store.task(accepted.run)
        with self.assertRaises(HTTPException):
            auto.read_trigger(job["sessionId"],job["id"],date(2026,12,1),self.request)

    def test_condition_filters_and_disabling_trigger_while_dispatch_is_pending(self):
        config = self.body.model_dump()
        config["triggerConditions"] = {self.a: {"kinds":["strokes"], "operations":["confirmed"]}}
        with self.store._write() as conn:
            conn.execute(update(auto.rules).values(config=config))
        with patch.object(auto, "dispatch"):
            self.run_scan([self.change(1,1,kind="moves"), self.change(2,2,"revised"), self.change(3,3)])
        pending, = self.view()["events"]
        self.assertEqual(pending["status"], "pending")
        with self.store._write() as conn:
            for enabled, minute in ((False,4),(True,6)):
                conn.execute(insert(instance_changes).values(instance=self.a, enabled=enabled,
                             recorded_at=auto.stamp(self.start+timedelta(minutes=minute))))
        auto.dispatch(self.store, pending["id"], self.start + timedelta(minutes=11))
        self.assertEqual(self.view()["events"][0]["status"], "disabled")
        with self.store.db.connect() as conn:
            rule = conn.execute(select(auto.rules)).one()
            choices = {r.id: auto.record(r) for r in conn.execute(select(instances))}
        auto.retain(self.store, rule, self.change(4,5), choices, self.start + timedelta(minutes=15))
        self.assertEqual(len(self.view()["events"]), 1)
        self.assertEqual(self.store.sessions(), [])
