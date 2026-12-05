import json
import sqlite3
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from market_research import minute_feed, minute_structure
from market_research.frameworks import registry
from server.framework_signals import observation_at, scan


SYMBOL = "601398.SH"
DAY = date(2026, 1, 8)
PREV = "2026-01-07"
OPEN = datetime(2026, 1, 8, 1, 31, tzinfo=timezone.utc)
CLOSE = OPEN.replace(hour=7, minute=0)
REST = "http://minute.test"
EPOCH = "10000000-0000-0000-0000-000000000001"


class SourceSignalTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.folder = Path(tmp.name)
        self.minute = self.folder / "minute.db"
        env = patch.dict("os.environ", MARKET_DATA_URL=REST, RESEARCH_MARKET_EXPERIMENT_DIR=tmp.name,
                         RESEARCH_MINUTE_RESEARCH_DB=str(self.minute))
        env.start()
        self.addCleanup(env.stop)
        self.one_minute = dict(instanceId="f"*64, frameworkId="chanlun", symbol=SYMBOL, samplingPeriod="1m")

    def ingest(self, water, received, slots, op=None, resnapshot=False, projected=None):
        class Clock(datetime):
            @classmethod
            def now(cls, tz):
                return received.astimezone(tz)

        rows = []
        for i, slot in enumerate(slots, 1):
            end = OPEN + timedelta(minutes=slot if slot < 120 else slot + 90)
            low = 10 + abs(slot % 12 - 6)
            row = dict(symbol=SYMBOL, tradeDate=DAY.isoformat(), minuteEndAt=end.isoformat(), releaseId=water,
                       availableAt=CLOSE.isoformat(), source="test", batchId=water, bar={"high":low+1,"low":low})
            if op:
                row.update(operation=op, itemNo=i)
                if op == "retract":
                    row["bar"] = None
            rows.append(row)
        packet = dict(rows=rows, dataVersion=f"{EPOCH}:{water}", availableAt=CLOSE.isoformat(),
                      coverage={"status":"observed_only"}, resumeCursor=f"r{water}", nextCursor=None)
        with patch.object(minute_feed,"_fetch", return_value=packet), patch.object(minute_feed,"datetime",Clock), \
                patch.object(minute_structure,"_projected_now",return_value=projected or received):
            return minute_structure.sync(self.minute, REST, SYMBOL, DAY.isoformat(), resnapshot=resnapshot)

    def test_minute_stream_first_snapshot_is_silent_then_corrections_withdrawals_and_reconfirmation(self):
        source = self.one_minute
        def read(after, through):
            return scan(None, source, DAY, after, through)
        self.assertEqual(read(OPEN, CLOSE), [])
        first = CLOSE + timedelta(seconds=1)
        second, third, fourth = (first + timedelta(seconds=n) for n in (1,2,3))
        self.ingest(1, first, range(140))
        self.assertEqual(read(OPEN,first), [])
        self.ingest(2, second, [78], "retract")
        self.ingest(3, third, [78], "insert")
        self.assertEqual(read(OPEN,second-timedelta(microseconds=1)), [])
        removed = read(first,second)
        restored = read(second,third)
        self.assertTrue(removed and restored)
        self.assertTrue(any(row["operation"]=="withdrawn" for row in removed))
        withdrawn = next(row for row in removed if row["operation"] == "withdrawn")
        self.assertEqual(withdrawn["before"]["status"], "confirmed")
        self.assertEqual(withdrawn["before"]["id"], withdrawn["sourceRef"]["objectId"])
        self.assertIn("end", withdrawn["before"])
        self.assertNotIn("children", withdrawn["before"])
        self.assertTrue(any(row["operation"]=="confirmed" for row in restored))
        self.assertTrue(all(row["triggerEligible"] and row["sourceRef"]["eventSeq"] > 0 for row in removed+restored))
        self.assertEqual(removed+restored,read(OPEN,third))
        self.assertEqual(len({row["eventId"] for row in removed+restored}),len(removed+restored))
        self.assertEqual(read(None,third),[])
        self.assertEqual(scan(None, {**source, "symbol":"000001.SZ"}, DAY, OPEN, third),[])
        pin = removed[0]["sourceRef"]
        # Pin the revision even when a subsequent release is visible at the checkpoint.
        v = observation_at(None, source, DAY, third, source_ref=pin)
        self.assertEqual((v["stateId"],v["summary"]["counts"]["bars"]), (pin["stateId"],139))
        with self.assertRaises(KeyError):
            observation_at(None,source,DAY,first,source_ref=pin)
        with patch.object(minute_feed,"_fetch",side_effect=minute_feed.FeedGap({"code":"CURSOR_EXPIRED"})):
            with self.assertRaises(minute_feed.FeedGap):
                minute_structure.sync(self.minute,REST,SYMBOL,DAY.isoformat())
        self.ingest(4, fourth, range(140), resnapshot=True)
        self.assertEqual(read(third,fourth), [])
        self.assertEqual(read(OPEN,fourth), removed+restored)

    def test_projection_after_scan_does_not_lose_events_or_expose_an_uncomputed_state(self):
        source = self.one_minute
        first = CLOSE + timedelta(seconds=1)
        consumed = first + timedelta(minutes=1)
        fence = consumed + timedelta(minutes=1)
        self.ingest(1, first, range(140))
        with patch.object(minute_structure, "project"):
            self.ingest(2, consumed, [78], "retract")
        self.assertEqual(scan(None, source, DAY, first, fence), [])
        # Simulate a restart and an OS clock that returns the exact previously scanned tick.
        with patch.object(minute_structure, "_projected_now", return_value=fence):
            minute_structure.project(self.minute, REST, SYMBOL, DAY.isoformat())
        self.assertEqual(observation_at(None, source, DAY, fence)["barCount"], 140)
        after = fence + timedelta(microseconds=1)
        changes = scan(None, source, DAY, fence, after)
        self.assertTrue(changes)
        self.assertTrue(all(datetime.fromisoformat(row["knownAt"]) == after for row in changes))
        self.assertTrue(all(row["triggerEligible"] for row in changes))
        self.assertEqual(observation_at(None, source, DAY, after)["barCount"], 139)
        self.assertEqual(scan(None, source, DAY, after, after + timedelta(minutes=1)), [])

    def test_visibility_record_survives_crash_and_next_day_recovery_is_historical(self):
        first = CLOSE + timedelta(seconds=1)
        self.ingest(1, first, range(140))
        publish = minute_structure._publish_ready
        def fail_after_commit(db):
            if db.execute("SELECT 1 FROM minute_structure_publication WHERE projected_at=''").fetchone():
                raise InterruptedError("after projection commit")
            publish(db)
        with patch.object(minute_structure, "_publish_ready", side_effect=fail_after_commit):
            with self.assertRaises(InterruptedError):
                self.ingest(2, first + timedelta(minutes=1), [78], "retract")
        reopened = first + timedelta(days=1)
        with patch.object(minute_structure, "_projected_now", return_value=reopened):
            changes = scan(None, self.one_minute, DAY, first, reopened)
        self.assertTrue(changes)
        self.assertTrue(all(row["historicalReplay"] and not row["triggerEligible"] for row in changes))
        self.assertTrue(all(datetime.fromisoformat(row["knownAt"]) == reopened for row in changes))
        with closing(sqlite3.connect(self.minute)) as db, db:
            # Snapshot rows from pre-publication-clock versions have no corresponding publication row.
            db.execute("DELETE FROM minute_structure_publication")
        self.assertEqual(scan(None, self.one_minute, DAY, OPEN, reopened), [])
        with self.assertRaises(KeyError):
            observation_at(None, self.one_minute, DAY, reopened)
        old = minute_structure.read_state(self.minute, REST, SYMBOL, DAY.isoformat())
        self.assertEqual(old["barCount"], 139)

    def test_scan_overlaps_projection_commit_without_skipping_a_release(self):
        first = CLOSE + timedelta(seconds=1)
        tick = first + timedelta(minutes=2)
        self.ingest(1, first, range(140))
        with patch.object(minute_structure, "project"):
            self.ingest(2, first + timedelta(minutes=1), [78], "retract")
        ready, finish, scanning = threading.Event(), threading.Event(), threading.Event()
        write_round = minute_structure._publish_round
        fence = minute_structure._scan_fence
        def hold(*args):
            write_round(*args)
            ready.set()
            if not finish.wait(5):
                raise TimeoutError("test did not release writer")
        def checkpoint(*args):
            scanning.set()
            return fence(*args)
        with patch.object(minute_structure, "_projected_now", return_value=tick), \
                patch.object(minute_structure, "_publish_round", side_effect=hold), \
                patch.object(minute_structure, "_scan_fence", side_effect=checkpoint), ThreadPoolExecutor(2) as pool:
            writer = pool.submit(minute_structure.project, self.minute, REST, SYMBOL, DAY.isoformat())
            try:
                self.assertTrue(ready.wait(5))
                reader = pool.submit(scan, None, self.one_minute, DAY, first, tick)
                self.assertTrue(scanning.wait(5))
                self.assertFalse(reader.done())
            finally:
                finish.set()
            writer.result(timeout=5)
            changes = reader.result(timeout=5)
        after = tick + timedelta(seconds=1)
        changes += scan(None, self.one_minute, DAY, tick, after)
        self.assertTrue(changes)
        self.assertEqual(changes, scan(None, self.one_minute, DAY, first, after))

    def daily_archive(self):
        day = DAY.isoformat()
        manifest = {"format":1,"symbol":SYMBOL,"geometry_version":"test/1","morphology_version":"test/1",
                    "sampling":"1d","t1_bar":day,
                    "data":{"symbol":SYMBOL,"actual_start":PREV,"t1":day,"data_version":"a"*64,
                            "adjustment":"hfq","snapshot_created_at":(CLOSE + timedelta(days=1)).isoformat()},
                    "experiments":{"A":{"actual_start":PREV}}}
        def record(obj,status,at=None):
            return {"id":obj,"status":status,"confirmed_at":at}
        def change(put, remove=(), revised=()):
            return {"strokes":{"put":put,"remove":remove,"changed_confirmed":revised,"stable_confirmed":0}}
        old = [record("old","confirmed",PREV),record("updated","confirmed",PREV)]
        new = [record("new","confirmed",day),record("updated","confirmed",day),record("forming","forming")]
        with closing(sqlite3.connect(self.folder / "experiment.sqlite")) as db, db:
            db.executescript("CREATE TABLE manifest(json TEXT); CREATE TABLE variants(name TEXT,json TEXT);"
                             "CREATE TABLE bars(day TEXT,json TEXT); CREATE TABLE replay(day TEXT,delta TEXT,meta TEXT);")
            db.execute("INSERT INTO manifest VALUES(?)", (json.dumps(manifest),))
            db.execute("INSERT INTO variants VALUES('A',?)",(json.dumps({"strokes":new}),))
            for trading_day, delta in ((PREV,change(old)),(day,change(new,["old"],["updated","old"]))):
                db.execute("INSERT INTO bars VALUES(?,?)",(trading_day,json.dumps({"date":trading_day})))
                db.execute("INSERT INTO replay VALUES(?,?,'{}')",(trading_day,json.dumps(delta)))
        state, = registry.get("chanlun").states(SYMBOL)["states"]
        return {**state,"instanceId":"a"*64}

    def test_daily_archived_prefix_filters_at_real_acquisition_and_pins_revision(self):
        source = self.daily_archive()
        acquired = CLOSE + timedelta(days=1)
        self.assertEqual(scan(None,source,DAY,OPEN,CLOSE), [])
        self.assertEqual(scan(None,source,date.fromisoformat(PREV),OPEN,acquired), [])
        with self.assertRaises(KeyError):
            observation_at(None,source,DAY,acquired-timedelta(microseconds=1))
        hits = scan(None,source,DAY,OPEN,acquired)
        self.assertEqual({(h["sourceRef"]["objectId"],h["operation"]) for h in hits},
                         {("new","confirmed"),("old","withdrawn"),("updated","revised")})
        self.assertTrue(all(h["historicalReplay"] and not h["triggerEligible"] for h in hits))
        objects = {h["sourceRef"]["objectId"]: h for h in hits}
        self.assertEqual(objects["old"]["before"]["id"], "old")
        self.assertIsNone(objects["old"]["after"])
        self.assertEqual(objects["updated"]["before"]["confirmed_at"], PREV)
        self.assertEqual(objects["updated"]["after"]["confirmed_at"], DAY.isoformat())
        self.assertEqual(hits,scan(None,source,DAY,OPEN,acquired))
        self.assertEqual(scan(None,source,DAY,acquired,acquired+timedelta(seconds=1)),[])
        frozen = observation_at(None,source,DAY,acquired,source_ref=hits[0]["sourceRef"])
        self.assertEqual((frozen["asOf"],frozen["summary"]["counts"]["bars"]), (DAY.isoformat(),2))
        with self.assertRaises(KeyError):
            observation_at(None,source,DAY,acquired,source_ref={**hits[0]["sourceRef"],"runId":"wrong"})
