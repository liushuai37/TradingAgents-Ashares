import unittest
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from server.chanlun.domain import Bar
from server.chanlun.geometry import PriceInterval, geometry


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
