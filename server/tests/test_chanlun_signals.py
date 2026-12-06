from datetime import datetime, timedelta, timezone
from decimal import Decimal
from random import Random
import unittest

from server.chanlun.centers import hierarchy
from server.chanlun.domain import Bar
from server.chanlun.engine import LIBRARY_RULE, analyze
from server.chanlun.signals import _nested_evidence, evaluate_signals
from test_chanlun_centers import children


def evaluate(prices, sign=1, *, tail_candidate=False, reference=None, current=None):
    # Mirror around 100 to exercise F12–F15 on positive-price paths.
    rows = children([100 + sign * p for p in prices])
    if tail_candidate:
        rows[-1].update(status="candidate", confirmed_at=None)
    ref = [0.8, 1.2, 1.0, 0.6] if reference is None else reference
    cur = [0.5, 0.7, 0.4, 0.2] if current is None else current
    macd = []
    for i, row in enumerate(rows):
        for j, height in enumerate(ref if i == 7 else cur):
            stamp = row["start_at"] + timedelta(days=j)
            macd.append({"ts": stamp, "available_at": stamp, "raw_id": f"bar:{i}:{j}",
                         "hist": None if height is None else sign * height})
    return rows, evaluate_signals(rows, hierarchy(rows), macd)


def synthetic_bars(seed, swings, mirror=False):
    """Reproducible OHLC input exercising the real A01–A06 stack, not gold annotations."""
    random = Random(seed)
    price = Decimal(10000)
    tick = Decimal("0.01")
    time = datetime(2000, 1, 1, tzinfo=timezone.utc)
    bars = []
    for i in range(swings):
        step = Decimal(random.randint(2, 60)) / 4
        if bool(i % 2) != mirror:
            step = -step
        for _ in range(4):
            price += step
            time += timedelta(hours=1)
            bars.append(Bar(str(len(bars)), time, time, price - tick, price + tick, price, price))
    return bars


class SignalTests(unittest.TestCase):
    trend = [24, 15, 22, 18, 27, 24, 30, 25, 35, 31, 38, 32, 45, 37, 43, 39]

    def test_s03_e33_e34_third_points_and_touches_both_directions(self):
        for sign, kind in [(1, "B3"), (-1, "S3")]:
            for retest, touches in [(17, False), (16, True)]:
                for candidate in [True, False]:
                    rows, result = evaluate([16, 10, 17, 11, 20, retest], sign, tail_candidate=candidate)
                    [point] = result["signals"]
                    self.assertEqual((point["kind"], point["touches_boundary"]), (kind, touches))
                    self.assertEqual(point["confirmed_at"], None if candidate else rows[-1]["confirmed_at"])
                    self.assertEqual(point["structural_level"], 1)
            self.assertFalse(evaluate([16, 10, 17, 11, 20], sign)[1]["signals"])
            self.assertFalse(evaluate([16, 10, 17, 11, 20, 15.9], sign)[1]["signals"])

    def test_s04_s05_e38_structure_strength_and_lag_then_first_second_points(self):
        for sign, first, second in [(1, "S1", "S2"), (-1, "B1", "B2")]:
            for end, completed in [(13, False), (16, True)]:
                rows, result = evaluate(self.trend[:end], sign, tail_candidate=not completed)
                [comparison] = result["divergences"]
                self.assertEqual(comparison["kind"], "trend_divergence")
                self.assertAlmostEqual(comparison["reference_area"], 3.6)
                self.assertAlmostEqual(comparison["terminal_area"], 1.8)
                self.assertAlmostEqual(comparison["area_ratio"], 0.5)
                self.assertEqual(comparison["status"], "confirmed" if completed else "candidate")
                self.assertIn("bar:7:3", comparison["evidence_ids"])
                self.assertIn("bar:11:3", comparison["evidence_ids"])
                [one] = [s for s in result["signals"] if s["kind"] == first]
                self.assertEqual(one["endpoint_at"], rows[11]["endpoint_at"])
                if completed:
                    self.assertGreater(one["confirmed_at"], one["endpoint_at"])
                    [two] = [s for s in result["signals"] if s["kind"] == second]
                    self.assertEqual(two["endpoint_at"], rows[13]["endpoint_at"])
                    self.assertGreaterEqual(two["confirmed_at"], one["confirmed_at"])
                else:
                    self.assertIsNone(one["confirmed_at"])
                    self.assertFalse(any(s["kind"] == second for s in result["signals"]))

    def test_e35_e36_e37_no_unsupported_trend_points(self):
        for ref in [[0.0] * 4, [None, None, 1, 2]]:
            _, result = evaluate(self.trend, reference=ref)
            [comparison] = result["divergences"]
            self.assertEqual((comparison["status"], comparison["area_ratio"]), ("unknown", None))
            self.assertFalse(any(p["kind"] in ("B1", "S1", "B2", "S2") for p in result["signals"]))
        for prices in [self.trend[:8], self.trend[:12] + [37]]:
            result = evaluate(prices)[1]
            self.assertFalse(any(d["kind"] == "trend_divergence" for d in result["divergences"]))
        result = evaluate(self.trend, current=[2, 2, 2, 2])[1]
        self.assertFalse(result["divergences"])

    def test_single_center_weakening_is_a_separate_consolidation_observation(self):
        rows = children([16, 10, 17, 11, 20, 17])
        struct = hierarchy(rows)
        macd = [{"ts": r["start_at"], "available_at": r["available_at"],
                 "raw_id": str(i), "hist": 3 if i == 1 else 1} for i, r in enumerate(rows)]
        result = evaluate_signals(rows, struct, macd)
        [comparison] = result["divergences"]
        self.assertEqual(comparison["kind"], "consolidation_divergence")
        self.assertFalse(any(p["kind"] in ("B1", "S1") for p in result["signals"]))

    def test_closed_bars_to_recursive_structures_and_mirrored_first_second_third_points(self):
        cfg = dict(symbol="SYNTHETIC", period="1h", price_basis="raw", data_version="engineering-fixture", rule_version=LIBRARY_RULE)
        for mirror, kinds in [(False, ("B1", "B2", "S3")), (True, ("S1", "S2", "B3"))]:
            bars = synthetic_bars(23, 350, mirror)
            complete = analyze(bars, as_of=bars[-1].ts, **cfg)
            for kind in kinds:
                point = next(p for p in complete["signals"] if p["kind"] == kind and p["status"] == "confirmed")
                before = analyze(bars, as_of=point["confirmed_at"] - timedelta(seconds=1), **cfg)
                self.assertFalse(any(s["id"] == point["id"] and s["status"] == "confirmed" for s in before["signals"]))
                then = analyze(bars, as_of=point["confirmed_at"], **cfg)
                self.assertIn(point, then["signals"])
                self.assertTrue(all(bars[int(raw)].available_at <= point["confirmed_at"]
                                    for raw in point["evidence_ids"]))
        bars = synthetic_bars(4, 430)
        snap = analyze(bars, as_of=bars[-1].ts, **cfg)
        level2 = next(z for z in snap["centers"] if z["structural_level"] == 2)
        members = {r["id"]: r for r in snap["moves"]}
        self.assertTrue(all(members[k]["status"] == "confirmed" for k in level2["member_ids"]))
        self.assertEqual([members[k]["direction"] for k in level2["seed_ids"]], ["down", "up", "down"])

    def test_interval_nesting_requires_a_member_path_matching_side_and_as_of(self):
        segments = children([8, 16, 11, 20])
        low = segments[0]
        parent = dict(low, id="move1", member_ids=[s["id"] for s in segments])
        parent.update(endpoint_at=segments[-1]["endpoint_at"], low=8, high=20)
        common = dict(low, anchor_id=low["id"], kind="S1", structural_level=1, price=16,
                      revision_available_at=low["confirmed_at"])
        included = dict(common, id="included")
        higher = dict(common, id="high", kind="S3", structural_level=2, anchor_id="move1",
                      available_at=segments[-1]["confirmed_at"])
        wrong_side = dict(common, id="wrong-side", kind="B3")
        unrelated = dict(common, id="unrelated", anchor_id="other-branch")
        late = dict(common, id="late", confirmed_at=higher["available_at"] + timedelta(days=1))
        out_of_range = dict(common, id="outside", price=21)
        _nested_evidence([higher, included, wrong_side, unrelated, late, out_of_range],
                         {s["id"]: s for s in [*segments, parent]})
        [entry] = higher["nested_evidence"]
        self.assertEqual((entry["id"], entry["structural_level"], entry["ancestor_ids"]),
                         ("included", 1, ["move1", low["id"]]))
