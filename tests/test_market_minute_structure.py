"""Minute structure recovery, release boundaries and strictly historical evidence."""
import json
import random
import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

from market_research import geometry, minute_feed, minute_structure as research


URL = "http://minute.test"
DAY = "2026-01-08"
STOCK = "601398.SH"
EPOCH = "10000000-0000-0000-0000-000000000001"
BEGIN = datetime.fromisoformat(f"{DAY}T01:31:00+00:00")
PUBLISHED = f"{DAY}T08:00:00Z"


def timestamp(slot):
    elapsed = slot if slot < 120 else slot + 90
    return (BEGIN + timedelta(minutes=elapsed)).isoformat().replace("+00:00", "Z")


def row(slot, release=1, *, op=None, item=1, value=None, stock=STOCK):
    peak = value if value is not None else 10 + abs(slot % 12 - 6)
    bar = None if op == "retract" else {"high": str(peak + 1), "low": str(peak)}
    result = {"symbol": stock, "tradeDate": DAY, "minuteEndAt": timestamp(slot), "releaseId": release,
              "availableAt": PUBLISHED, "source": "synthetic-test", "batchId": release, "bar": bar}
    if op:
        result.update(operation=op, itemNo=item)
    return result


def page(water, rows=(), *, next_cursor=None, resume=None, coverage="observed_only"):
    return {"rows": list(rows), "dataVersion": f"{EPOCH}:{water}", "availableAt": PUBLISHED,
            "coverage": {"status": coverage}, "resumeCursor": resume, "nextCursor": next_cursor}


class MinuteStructureTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.db = Path(temp.name) / "research.db"
        self.args = self.db, URL, STOCK, DAY

    def sync(self, *pages, **kwargs):
        with patch.object(minute_feed, "_fetch", side_effect=pages):
            return research.sync(*self.args, **kwargs)

    def test_replay_at_every_version_with_correction_retraction_lunch_and_repair(self):
        # One published baseline, interrupted network fetch on the second page.
        with self.assertRaises(ConnectionError):
            self.sync(page(1, [row(i) for i in range(100)], next_cursor="p2"), ConnectionError())
        with self.assertRaises(KeyError):
            research.read_state(*self.args)
        baseline = self.sync(page(1, [row(i) for i in range(100, 140)], resume="r1"))
        self.assertEqual(len(baseline["continuity"]), 1)
        self.assertGreater(baseline["counts"]["strokeCenters"], 0)
        self.assertGreater(baseline["counts"]["strokeMoves"], 0)
        self.assertEqual(baseline, research.replay(*self.args))
        with self.assertRaises(ConnectionError):
            self.sync(page(4, [row(16, 2, op="correct", value=23), row(78, 3, op="retract")],
                           next_cursor="p4"), ConnectionError())
        self.assertEqual(research.read_state(*self.args), baseline)
        state = self.sync(page(4, [row(78, 4, op="insert")], resume="r4"))
        self.assertEqual(len(state["continuity"]), 1)
        for version, span_count in ((1, 1), (2, 1), (3, 2), (4, 1)):
            pinned = dict(generation=1, data_version=f"{EPOCH}:{version}")
            state = research.read_state(*self.args, **pinned)
            self.assertEqual(len(state["continuity"]), span_count)
            self.assertEqual(state["continuityCount"], span_count)
            self.assertEqual(state["internalMissingSlotCount"], int(version == 3))
            self.assertEqual(state["hasInternalGaps"], version == 3)
            self.assertEqual(state["lastMinuteEndAt"], timestamp(139))
            self.assertEqual(state, research.replay(*self.args, **pinned))
        seen = []
        after = 0
        while True:
            events = research.read_events(*self.args, after=after, limit=70)
            seen.extend(events["events"])
            if events["nextAfter"] is None:
                break
            after = events["nextAfter"]
        self.assertEqual(len({e["seq"] for e in seen}), len(seen))
        revisions = [e for e in seen if e["releaseId"] == 3]
        self.assertIn(("sourceMinutes", "removed"), [(e["layer"], e["operation"]) for e in revisions])
        self.assertTrue(any(e["layer"] == "strokeCenters" for e in revisions))
        self.assertTrue(all(e["causeMinutes"] == [timestamp(78)] for e in revisions))
        with ThreadPoolExecutor(max_workers=2) as pool:
            list(pool.map(lambda _: research.project(*self.args), range(2)))
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM minute_structure_event").fetchone()[0], len(seen))
        self.assertEqual(state, self.sync(page(4, resume="r4")))

    def test_known_time_gap_and_reseed_do_not_cross_generation(self):
        baseline = self.sync(page(1, [row(0)], resume="r1"))
        consumed = datetime.fromisoformat(baseline["consumedAt"])
        with self.assertRaises(KeyError):
            research.read_state(*self.args, known_at=(consumed - timedelta(microseconds=1)).isoformat())
        details = {"code": "CURSOR_EXPIRED"}
        with self.assertRaises(minute_feed.FeedGap):
            self.sync(minute_feed.FeedGap(details))
        self.assertEqual(research.read_state(*self.args, known_at=consumed.isoformat()), baseline)
        self.assertEqual(research.read_state(*self.args)["status"], "gap")
        self.assertEqual(research.replay(*self.args)["gap"], details)
        next_gen = self.sync(page(7, [], resume="r7", coverage="unpublished"), resnapshot=True)
        self.assertEqual((next_gen["generation"], next_gen["status"]), (2, "unpublished"))
        self.assertEqual(research.read_state(*self.args, known_at=consumed.isoformat()), baseline)
        self.assertEqual(research.read_state(*self.args, generation=1, data_version=baseline["dataVersion"]), baseline)
        with self.assertRaises(KeyError):
            research.read_state(*self.args, generation=1, data_version=next_gen["dataVersion"])
        with self.assertRaises(ValueError):
            research.read_state(*self.args, known_at="2026-01-09")
        self.assertEqual(research.read_events(*self.args, generation=2)["events"], [])

    def test_read_scope_isolated_and_projection_failure_is_atomic(self):
        ready = self.sync(page(1, [row(0)], resume="r1"))
        other = "000001.SZ"
        with patch.object(minute_feed, "_fetch", return_value=page(1, [row(0, stock=other)], resume="s1")):
            other_state = research.sync(self.db, URL, other, DAY)
        self.assertNotEqual(other_state["stateId"], ready["stateId"])
        with self.assertRaises(KeyError):
            research.read_state(*self.args, consumer="other")
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("""CREATE TRIGGER fail BEFORE INSERT ON minute_structure_event WHEN NEW.water=2
                          BEGIN SELECT raise(ABORT,'stop'); END""")
        with self.assertRaisesRegex(sqlite3.IntegrityError, "stop"):
            self.sync(page(2, [row(1, 2, op="insert")], resume="r2"))
        self.assertEqual(research.read_state(*self.args), ready)
        with closing(sqlite3.connect(self.db)) as db:
            db.execute("DROP TRIGGER fail")
        research.project(*self.args)
        self.assertEqual(research.read_state(*self.args), research.replay(*self.args))
        self.assertEqual(research.read_state(*self.args)["barCount"], 2)

    def test_idle_watermarks_reuse_full_input_and_legacy_headers_remain_reproducible(self):
        orig = self.sync(page(1, [row(i) for i in range(25)], resume="r1"))
        with closing(sqlite3.connect(self.db)) as db, db:
            raw = json.loads(db.execute("SELECT state FROM minute_structure_snapshot").fetchone()[0])
            for field in ("parameters","t0","lastMinuteEndAt","continuityCount","hasInternalGaps","internalMissingSlotCount"):
                raw.pop(field)
            old_bytes = json.dumps(raw)
            db.execute("UPDATE minute_structure_snapshot SET state=?", (old_bytes,))
        self.assertEqual(research.read_state(*self.args), orig)
        with patch.object(research, "_calculate", side_effect=AssertionError("unchanged input recomputed")):
            for n in (2, 3):
                self.sync(page(n, resume=f"r{n}"))
        with closing(sqlite3.connect(self.db)) as db:
            rows = db.execute("SELECT state FROM minute_structure_snapshot ORDER BY water").fetchall()
            self.assertEqual(rows[0][0], old_bytes)
            self.assertTrue(all(json.loads(r[0])["_inputWater"] == 1 for r in rows[1:]))
        for n in (1, 2, 3):
            kw = {"data_version": f"{EPOCH}:{n}"}
            state = research.read_state(*self.args, **kw)
            self.assertEqual(state, research.replay(*self.args, **kw))
            self.assertEqual(state["sourceMinutes"], orig["sourceMinutes"])
            self.assertEqual(state["stateId"], research.state_identity(framework="chanlun", symbol=state["symbol"],
                sampling=state["samplingPeriod"], t0=state["t0"], parameters=state["parameters"],
                rule_version=state["ruleVersion"], data_version=state["dataVersion"]))

    def test_nested_inclusions_and_middle_corrections_match_full_calculation(self):
        rng = random.Random(7531)
        values = []
        previous, groups = [], []
        for pos in range(120):
            low = Decimal(rng.randrange(3, 13))
            values.append(geometry.PriceBar(timestamp(pos), low + rng.randrange(1, 7), low))
            if pos and pos % 7 == 0:
                i = rng.randrange(pos)
                values[i] = geometry.PriceBar(timestamp(i), Decimal(21), Decimal(7))
            result = geometry.analyze_minute_geometry(values, previous_bars=previous, previous_groups=groups)
            self.assertEqual(result, geometry.analyze_minute_geometry(values))
            groups, previous = result["merged"], list(values)

    def test_out_of_order_page_or_future_publication_does_not_advance(self):
        with self.assertRaisesRegex(ValueError, "pages are out of order"):
            self.sync(page(1, [row(2)], next_cursor="p2"), page(1, [row(0)], resume="r1"))
        with self.assertRaisesRegex(ValueError, "publication times"):
            self.sync(page(1, [{**row(3), "availableAt": f"{DAY}T00:00:00Z"}], resume="r1"))
        valid = self.sync(page(1, [row(3)], resume="r1"))
        self.assertEqual([b["minuteEndAt"] for b in valid["sourceMinutes"]], [timestamp(2), timestamp(3)])


if __name__ == "__main__":
    unittest.main()
