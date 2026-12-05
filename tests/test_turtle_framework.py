from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
import json
import os
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from fastapi import HTTPException
from sqlalchemy import select, update

from market_research import data
from market_research.frameworks import registry
from server import automatic_research as automatic, framework_instances as instances, framework_signals as signals
from server.store import Store


class TurtleFrameworkTests(unittest.TestCase):
    stock = "601398.SH"

    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.root = Path(d.name)
        env = patch.dict(os.environ, RESEARCH_MARKET_EXPERIMENT_DIR=d.name)
        env.start()
        self.addCleanup(env.stop)
        self.days = []
        day = date(2025,9,1)
        while len(self.days) < 70:
            if day.weekday() < 5:
                self.days.append(day)
            day += timedelta(days=1)
        self.f = registry.get("turtle")

    def publish(self, name, last, *, prices=None, gaps=(), suspended=(), stamp=None, source="test-daily"):
        prices = prices or {}
        days = self.days[:last+1]
        indexes = {d:i for i,d in enumerate(days)}
        tables = {"trade_cal":[], "daily":[], "adj_factor":[], "suspend_d":[]}
        day = days[0]
        while day <= days[-1]:
            key = day.strftime("%Y%m%d")
            tables["trade_cal"].append({"exchange":"SSE","cal_date":key,"is_open":int(day in indexes)})
            if day in indexes:
                i = indexes[day]
                if i in suspended:
                    tables["suspend_d"].append({"ts_code":self.stock,"trade_date":key,"suspend_type":"S","suspend_timing":""})
                elif i not in gaps:
                    price = prices.get(i,10)
                    row = {"ts_code":self.stock,"trade_date":key}
                    tables["daily"].append({**row,"open":price,"high":price+1,"low":price-1,"close":price,"vol":100})
                    tables["adj_factor"].append({**row,"adj_factor":2})
            day += timedelta(days=1)
        path = self.root / name / "snapshot.json"
        frozen = data.write_snapshot(path,self.stock,days[0],days[-1],source,tables)
        packet = json.loads(path.read_bytes())
        stamp = stamp or datetime.combine(days[-1],time(7,1),timezone.utc)
        packet["retrieved_at"] = stamp.isoformat()
        path.write_text(json.dumps(packet),encoding="utf-8")
        return frozen.metadata["data_version"]

    def state(self,version,variant="20-10"):
        return next(s for s in self.f.states(self.stock)["states"] if s["dataVersion"]==version and s["variant"]==variant)

    def row(self,state,i):
        return self.f.replay(state["stateId"],self.days[i].isoformat())["summary"]

    def test_prior_channel_atr_units_stops_raw_price_and_prefix(self):
        prices = {20:12,21:14,22:17,23:11}
        version = self.publish("full",60,prices=prices)
        state = self.state(version)
        self.assertEqual(self.row(state,19)["status"],"warmup")
        self.assertIsNone(self.row(state,19)["entryHigh"])
        self.assertEqual(self.row(state,19)["atr"],4)
        enter = self.row(state,20)
        self.assertEqual((enter["entryHigh"],enter["rawClose"],enter["adjustedClose"],enter["priorAtr"]), (22,12,24,4))
        self.assertAlmostEqual(enter["atr"],4.1)
        self.assertEqual((enter["units"],enter["nextAddPrice"],enter["stopPrice"]),(1,26,16))
        add = self.row(state,21)
        self.assertEqual((add["events"][0]["kind"],add["units"],add["nextAddPrice"],add["stopPrice"]),("turtleAdd",3,30,20))
        self.assertEqual(self.row(state,22)["units"],4)
        self.assertIsNone(self.row(state,22)["nextAddPrice"])
        self.assertEqual(self.row(state,23)["events"][0]["reason"],"protective_stop")
        self.assertEqual(self.row(self.state(version,"55-20"),20)["status"],"warmup")
        prefix_version = self.publish("prefix",21,prices=prices)
        self.assertEqual(add,self.row(self.state(prefix_version),21))
        frozen = self.f.replay(state["stateId"],self.days[21].isoformat())
        self.assertTrue(all(r["date"] <= self.days[21].isoformat() for r in frozen["snapshot"]["rows"]))
        frozen["summary"]["events"].clear()
        self.assertEqual(self.row(state,21)["events"],add["events"])
        with self.assertRaises(ValueError):
            self.f.replay(state["stateId"],"2099-12-01")
        stream = self.f.get_events(state["stateId"],self.days[22].isoformat(),limit=2)
        self.assertEqual([r["day"] for r in stream["events"]],[self.days[20].isoformat(),self.days[21].isoformat()])
        self.assertEqual(self.f.get_events(state["stateId"],self.days[22].isoformat(),after=stream["nextAfter"])["events"][0]["day"],
                         self.days[22].isoformat())

    def test_known_suspensions_keep_state_and_missing_quotes_break_path(self):
        version = self.publish("quotes",66,prices={20:12,22:8.5,48:7,55:12},suspended=(21,),gaps=(24,))
        state = self.state(version)
        suspended = self.row(state,21)
        self.assertEqual((suspended["status"],suspended["units"],suspended["rawClose"]),("suspended",1,None))
        self.assertEqual(self.row(state,22)["events"][0]["reason"],"channel_exit")
        self.assertIsNone(self.row(state,24)["units"])
        self.assertEqual(self.row(state,24)["status"],"gap")
        self.assertEqual(self.row(state,24)["lastQuoteDate"],self.days[23].isoformat())
        self.assertIsNone(self.row(state,37)["units"])
        self.assertIsNone(self.row(state,37)["atr"])
        self.assertEqual(self.row(state,48)["units"],0)
        self.assertEqual(self.row(state,48)["events"],[])
        self.assertEqual(self.row(state,55)["events"][0]["kind"],"turtleEntry")

    def test_same_day_revisions_withdrawal_restoration_pinned_evidence_and_actual_dispatch(self):
        end = self.days[20]
        base = self.state(self.publish("seed",19))
        t0 = datetime.combine(end,time(7),timezone.utc)
        stamps = [t0 + timedelta(minutes=i) for i in range(1,5)]
        versions = [self.publish(name,20,prices={20:price},stamp=at) for name,price,at in
                    zip(("first","revised","withdrawn","restored"),(12,12.25,10,12),stamps)]
        store = Store("sqlite:///"+(self.root/"sessions.db").as_posix())
        self.addCleanup(store.db.dispose)
        req = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=store)))
        instance = instances.configure(self.stock,instances.InstanceInput(frameworkId="turtle",samplingPeriod="1d",stateId=base["stateId"]),req)
        ident = instance["instanceId"]
        self.assertEqual(instance["source"],self.f.source(base["stateId"]))
        rule_input = automatic.RuleInput(strategy="海龟日线",mode="offline",triggerInstanceIds=[ident],researchInstanceIds=[ident],
                    triggerConditions={ident:{"kinds":["turtleEntry"],"operations":["confirmed","revised"]}})
        with self.assertRaises(HTTPException):
            automatic.configure(store,self.stock,automatic.RuleInput.model_validate({**rule_input.model_dump(),
                "triggerConditions":{ident:{"kinds":["segments"],"operations":["confirmed"]}}}))
        rule_id = automatic.configure(store,self.stock,rule_input)["ruleId"]
        with store._write() as conn:
            conn.execute(update(automatic.rules).where(automatic.rules.c.id==rule_id).values(since=t0.isoformat(),checked=t0.isoformat()))
            conn.execute(update(instances.instance_changes).values(recorded_at=t0.isoformat()))
        events = signals.scan(store,instance,end,t0,stamps[-1])
        self.assertEqual([e["operation"] for e in events],["confirmed","revised","withdrawn","confirmed"])
        self.assertEqual(len({e["sourceRef"]["objectId"] for e in events}),1)
        self.assertEqual(len({e["eventId"] for e in events}),4)
        self.assertEqual(events[0]["sourceRef"]["dataVersion"],versions[-1])
        self.assertEqual(events,signals.scan(store,instance,end,t0,stamps[-1]))
        for e in events:
            pinned = signals.observation_at(store,instance,end,stamps[-1],source_ref=e["sourceRef"])
            self.assertEqual(pinned["runId"],e["sourceRef"]["runId"])
            self.assertEqual(pinned["summary"]["events"],[e["after"]] if e["after"] else [])
        with self.assertRaises(KeyError):
            signals.observation_at(store,instance,end,stamps[0],source_ref=events[1]["sourceRef"])
        self.assertEqual(self.f.get_events(self.state(versions[2])["stateId"],end.isoformat())["events"][-1]["changes"][0]["operation"],
                         "withdrawn")
        self.assertEqual(self.f.get_snapshot(base["stateId"])["asOf"],self.days[19].isoformat())
        for at in (stamps[-1],stamps[-1]+timedelta(seconds=2)):
            automatic.poll(store,at)
        with store.db.connect() as conn:
            statuses = list(conn.execute(select(automatic.signals.c.status,automatic.signals.c.run)
                            .order_by(automatic.signals.c.known)))
            self.assertEqual([r.status for r in statuses],["invalidated","invalidated","withdrawn","queued"])
            run = statuses[-1].run
            self.assertEqual(conn.execute(select(instances.bindings.c.header).where(instances.bindings.c.task==run)).scalar_one()
                             ["dataVersion"],versions[-1])
        # A correction accepted the next day retires the signal without generating a new historical entry.
        next_day = self.days[21]
        late = datetime.combine(next_day,time(7,1),timezone.utc)
        self.publish("late",21,stamp=late)
        correction, = signals.scan(store,instance,next_day,late-timedelta(minutes=1),late)
        self.assertEqual(correction["operation"],"withdrawn")
        self.assertFalse(correction["triggerEligible"])
        self.assertEqual(correction["tradeDate"],end.isoformat())
        automatic.poll(store,late)
        automatic.poll(store,late)
        with store.db.connect() as conn:
            history = list(conn.execute(select(automatic.signals.c.status,automatic.signals.c.run)
                           .order_by(automatic.signals.c.known)))
            self.assertEqual(history[-1].status,"withdrawn")
            self.assertEqual([r.run for r in history if r.run],[run])

    def test_real_icbc_uses_frozen_versions(self):
        with patch.dict(os.environ):
            os.environ.pop("RESEARCH_MARKET_EXPERIMENT_DIR",None)
            state = next((s for s in self.f.states(self.stock)["states"] if s["variant"]=="20-10" and
                          s["dataVersion"]=="63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27"), None)
            if not state:
                self.skipTest("需要已归档的工商银行实际原始行情")
            one = self.f.replay(state["stateId"],"2026-11-18")["summary"]
            two = self.f.replay(state["stateId"],"2026-12-02")["summary"]
            self.assertEqual((one["rawClose"],two["rawClose"],two["entryHigh"],two["exitLow"]), (9.06,9.1,24.674,23.01))
            self.assertAlmostEqual(two["atr"],0.5710236767050981)
            self.assertEqual((one["units"],two["units"]),(4,4))
