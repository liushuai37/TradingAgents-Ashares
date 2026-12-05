import hashlib
import json
import unittest
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

from market_research.geometry import PriceBar, analyze_geometry, analyze_minute_geometry
from server.chanlun.domain import Bar
from server.chanlun.geometry import PriceInterval, geometry


ICBC_MINUTES = (Path(__file__).resolve().parents[2] / ".research" / "cockpit-validation"
                / "icbc-20261202-stk-mins.json")


def bars(intervals):
    start = datetime(2026, 1, 1, 15, tzinfo=timezone(timedelta(hours=8)))
    result = []
    for i, (low, high) in enumerate(intervals, 1):
        stamp = start + timedelta(days=i)
        low, high = Decimal(str(low)), Decimal(str(high))
        result.append(Bar(id=f"K{i}", ts=stamp, available_at=stamp, low=low, high=high, open=low, close=high))
    return result


def bounds(result):
    return [(row["low"], row["high"]) for row in result["merged_bars"]]


class ChanGeometryTests(unittest.TestCase):
    @unittest.skipUnless(ICBC_MINUTES.is_file(), "需要本机 2026-12-02 工行历史分钟归档")
    def test_frozen_icbc_minute_replay_all_prefixes(self):
        rows = sorted(json.loads(ICBC_MINUTES.read_text(encoding="utf-8-sig")), key=lambda r: r["trade_time"])
        source = [
            [r["ts_code"], r["trade_time"], *(format(Decimal(str(r[k])).normalize(), "f")
                                             for k in ("open", "high", "low", "close"))] for r in rows
        ]
        self.assertEqual(hashlib.sha256(json.dumps(source, separators=(",", ":")).encode()).hexdigest(),
                         "6f635f3f04712b50e9b6d35e63a33ef99780f59f434c8636376522da5b994bbf")
        prices, library_inputs, previous_groups = [], [], []
        shanghai = timezone(timedelta(hours=8))
        for _, stamp, opening, high, low, close in source:
            # This archived provider labelled the start. Use a close-time replay clock.
            start = datetime.fromisoformat(stamp).replace(tzinfo=shanghai)
            end = (start + timedelta(minutes=1)).astimezone(timezone.utc)
            key = end.isoformat().replace("+00:00", "Z")
            prices.append(PriceBar(key, Decimal(high), Decimal(low)))
            library_inputs.append(Bar(key, end, end, Decimal(low), Decimal(high), Decimal(opening), Decimal(close)))
            incremental = analyze_minute_geometry(
                prices, previous_bars=prices[:-1], previous_groups=previous_groups
            )
            self.assertEqual(incremental, analyze_minute_geometry(prices), key)
            previous_groups = incremental["merged"]
            library = geometry(library_inputs)
            for group, row in zip(library["merged_bars"], previous_groups, strict=True):
                self.assertEqual((group["raw_ids"], group["direction"], group["low_source_id"], group["high_source_id"]),
                                 (row["children"], row["direction"], row["low_at"], row["high_at"]), key)
            for point, row in zip(library["fractals"], incremental["fractals"], strict=True):
                confirmed = point["confirmed_at"]
                self.assertEqual((point["source_id"], point["kind"], point["price"],
                                  confirmed.isoformat().replace("+00:00", "Z") if confirmed else None),
                                 (row["start"], row["direction"], Decimal(row["price"]), row["confirmed_at"]), key)
        self.assertEqual((len(prices), len(previous_groups), len(incremental["fractals"])), (240, 48, 31))

    def test_every_prefix_projects_the_same_sources_with_distinct_knowledge_clocks(self):
        inputs = bars([(8, 12), (9, 11), (9, 11), (10, 13), (11, 15),
                       (11, 15), (10, 14), (11, 13), (8, 12), (12, 16)])
        # Simulate an older bar first observed after later bars had closed.
        delayed = inputs[8].ts + timedelta(minutes=10)
        inputs[2] = replace(inputs[2], available_at=delayed)
        daily = [PriceBar(b.ts.date().isoformat(), b.high, b.low) for b in inputs]
        origins = {b.id: b.ts.date().isoformat() for b in inputs}
        for count in range(len(inputs) + 1):
            with self.subTest(count=count):
                lib = geometry(inputs[:count])
                strict = analyze_geometry(daily[:count])
                for group, row in zip(lib["merged_bars"], strict["merged"], strict=True):
                    self.assertEqual([origins[k] for k in group["raw_ids"]], row["children"])
                    self.assertEqual((origins[group["low_source_id"]], origins[group["high_source_id"]]),
                                     (row["low_at"], row["high_at"]))
                    self.assertEqual(group["status"] == "confirmed", row["status"] == "confirmed")
                    if row["confirmed_at"]:
                        confirm_day = next(b.ts for b in inputs if b.ts.date().isoformat() == row["confirmed_at"])
                        self.assertEqual(group["confirmed_at"], max(delayed, confirm_day))
                for point, row in zip(lib["fractals"], strict["fractals"], strict=True):
                    self.assertEqual((origins[point["source_id"]], point["kind"], point["price"]),
                                     (row["start"], row["direction"], Decimal(row["price"])))
                    self.assertEqual(point["confirmed_at"] is None, row["confirmed_at"] is None)
                    self.assertGreaterEqual(point["available_at"], delayed)
        top = lib["fractals"][0]
        self.assertEqual(top["source_id"], "K5")  # K6 ties K5; the earlier high survives.
        self.assertEqual(top["confirmed_at"], delayed)

    def test_f01_to_f06_closed_boundaries_point_intersection_and_gap(self):
        def interval(low, high):
            return PriceInterval(Decimal(low), Decimal(high))

        a, point, touching, separated = interval(10, 15), interval(15, 15), interval(15, 20), interval(16, 20)
        self.assertTrue(a.contains(point))
        self.assertTrue(a.contains(a))
        self.assertFalse(point.contains(a))
        self.assertTrue(point.intersects(touching))
        self.assertTrue(a.intersects(touching))
        self.assertFalse(a.has_gap(touching))
        self.assertTrue(separated.has_gap(a))
        self.assertFalse(a.intersects(separated))
        self.assertEqual(a.direction_to(point), 0)
        self.assertEqual(a.direction_to(touching), 1)
        with self.assertRaises(ValueError):
            interval(16, 15)
        with self.assertRaises(ValueError):
            a.merge_contained(separated, 1)
        with self.assertRaises(ValueError):
            a.merge_contained(point, 0)

    def test_e09_to_e12_direction_equality_and_order(self):
        for case, intervals, expected in [
            ("E09-up", [(8, 12), (10, 15), (11, 13)], [(8, 12), (11, 15)]),
            ("E09-down", [(13, 18), (10, 15), (11, 13)], [(13, 18), (10, 13)]),
            ("E10", [(8, 12), (10, 15), (10, 15)], [(8, 12), (10, 15)]),
            ("E11", [(8, 12), (10, 15), (10, 17)], [(8, 12), (10, 17)]),
            ("E12", [(8, 12), (10, 15), (11, 14), (10, 16)], [(8, 12), (11, 16)]),
            ("E12-compare-merged", [(8, 12), (10, 15), (11, 12), (13, 14)], [(8, 12), (13, 15)]),
        ]:
            with self.subTest(case=case):
                inputs = bars(intervals)
                result = geometry(inputs)
                self.assertEqual(bounds(result), expected)
                self.assertEqual(result["merged_bars"][-1]["raw_ids"], [b.id for b in inputs[1:]])
        tied = geometry(bars([(8, 12), (10, 15), (10, 15)]))["merged_bars"][-1]
        self.assertEqual((tied["low_source_id"], tied["high_source_id"]), ("K2", "K2"))

    def test_e13_initial_buffer_and_first_noncontained_raw_pair(self):
        inputs = bars([(10, 15), (11, 13), (12, 14)])
        self.assertEqual(geometry([]), {"merged_bars": [], "pending_ids": [], "fractals": []})
        self.assertEqual(geometry(inputs[:2]), {"merged_bars": [], "pending_ids": ["K1", "K2"], "fractals": []})
        replayed = geometry(inputs)
        self.assertEqual(replayed["pending_ids"], [])
        self.assertEqual(bounds(replayed), [(12, 15)])
        self.assertEqual(replayed["merged_bars"][0]["available_at"], inputs[2].available_at)

    def test_e14_and_e15_monotone_or_engulfing_candles_produce_no_fractal(self):
        for intervals, expected in [
            ([(10, 15), (11, 16), (12, 17)], [(10, 15), (11, 16), (12, 17)]),
            ([(7, 10), (8, 11), (6, 14), (9, 15)], [(7, 10), (8, 14), (9, 15)]),
        ]:
            with self.subTest(intervals=intervals):
                result = geometry(bars(intervals))
                self.assertEqual(bounds(result), expected)
                self.assertEqual(result["fractals"], [])

    def test_s01_raw_extrema_sources_candidate_visibility_and_confirmation(self):
        inputs = bars([(8, 11), (10, 15), (11, 13), (9, 12), (7, 10), (8, 11)])
        self.assertEqual(geometry(inputs[:3])["fractals"], [])
        [first] = geometry(inputs[:4])["fractals"]
        self.assertEqual((first["status"], first["confirmed_at"]), ("candidate", None))
        result = geometry(inputs)
        self.assertEqual(bounds(result), [(8, 11), (11, 15), (9, 12), (7, 10), (8, 11)])
        merged = result["merged_bars"][1]
        self.assertEqual((merged["low_source_id"], merged["high_source_id"]), ("K3", "K2"))
        top, bottom = result["fractals"]
        self.assertEqual((top["id"], top["price"], top["endpoint_at"]), (first["id"], 15, inputs[1].ts))
        self.assertEqual((top["status"], top["available_at"], top["confirmed_at"]),
                         ("confirmed", inputs[3].available_at, inputs[4].available_at))
        self.assertEqual(set(top["evidence_ids"]), {b.id for b in inputs[:5]})
        self.assertEqual(top["parent_ids"], [m["id"] for m in result["merged_bars"][:3]])
        self.assertEqual((bottom["kind"], bottom["price"], bottom["endpoint_at"]), ("bottom", 7, inputs[4].ts))
        self.assertEqual((bottom["status"], bottom["available_at"], bottom["confirmed_at"]),
                         ("candidate", inputs[5].available_at, None))

    def test_late_input_prevents_backdating_and_right_containment_does_not_seal(self):
        inputs = bars([(8, 11), (10, 15), (9, 12), (10, 11), (7, 10)])
        late = inputs[-1].ts + timedelta(hours=2)
        inputs[0] = replace(inputs[0], available_at=late)
        [candidate] = geometry(inputs[:-1])["fractals"]
        self.assertEqual((candidate["available_at"], candidate["confirmed_at"]), (late, None))
        [confirmed] = geometry(inputs)["fractals"]
        self.assertEqual((confirmed["available_at"], confirmed["confirmed_at"]), (late, late))
        self.assertEqual(confirmed["id"], candidate["id"])

    def test_candidate_revision_records_when_its_new_evidence_was_available(self):
        inputs = bars([(8, 11), (10, 15), (9, 12), (10, 11), (7, 10)])
        for end in (3, 4, 5):
            [fx] = geometry(inputs[:end])["fractals"]
            self.assertEqual(fx["available_at"], inputs[2].available_at)
            self.assertEqual(fx["revision_available_at"], inputs[end - 1].available_at)
            self.assertEqual(fx["revision"], end - 2)
