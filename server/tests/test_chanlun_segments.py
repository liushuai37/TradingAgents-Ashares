from datetime import datetime, timedelta, timezone
from decimal import Decimal
import unittest

from server.chanlun.segments import build_segments


def strokes(prices):
    origin = datetime(2026, 1, 1, tzinfo=timezone.utc)
    out = []
    for i, (a, b) in enumerate(zip(prices, prices[1:])):
        start, end = origin + timedelta(days=i * 4), origin + timedelta(days=(i + 1) * 4)
        a, b = Decimal(a), Decimal(b)
        out.append({"id": f"bi{i}", "direction": "up" if a < b else "down", "start_at": start, "end_at": end,
                    "start_price": a, "end_price": b, "low": min(a, b), "high": max(a, b), "status": "confirmed",
                    "confirmed_at": end + timedelta(days=6), "evidence_ids": [f"K{i}", f"K{i+1}", f"K{i+2}"]})
    return out


class SegmentsTests(unittest.TestCase):
    def test_e21_and_s02_overlap_is_only_a_start(self):
        self.assertEqual(build_segments(strokes([10, 12, 5, 8])), ([], []))
        rows, _ = build_segments(strokes([10, 18, 13, 21, 15]))
        self.assertEqual((len(rows), rows[0]["status"], rows[0]["reason"]), (1, "candidate", "extending"))

    def test_disconnected_endpoints_do_not_make_a_segment(self):
        data = strokes([10, 18, 13, 21, 15])
        data[1]["start_price"] += Decimal(1)
        with self.assertRaises(ValueError):
            build_segments(data)

    def test_case1_symmetric_ownership_dates_and_touching_e22_e27(self):
        for prices in ([10, 18, 13, 21, 15, 19, 14], [25, 17, 22, 14, 20, 16, 21],
                       [10, 18, 13, 24, 18, 22, 15]):
            with self.subTest(prices=prices):
                data = strokes(prices)
                rows, _ = build_segments(data)
                done, other = rows
                self.assertEqual((done["status"], done["boundary_case"]), ("confirmed", 1))
                self.assertEqual(done["stroke_ids"], ["bi0", "bi1", "bi2"])
                self.assertEqual(done["feature_ids"], [["bi1"], ["bi3"], ["bi5"]])
                self.assertEqual(done["endpoint_at"], data[2]["end_at"])
                self.assertEqual(done["confirmed_at"], data[5]["confirmed_at"])
                self.assertEqual(other["start_price"], done["end_price"])
                self.assertEqual(other["start_at"], done["endpoint_at"])
                self.assertGreaterEqual(other["available_at"], done["confirmed_at"])
                data[-1]["status"] = "candidate"
                self.assertEqual(build_segments(data)[0][0]["status"], "candidate")

    def test_e23_e24_gap_waits_for_reverse_fractal_without_requiring_fill(self):
        data = strokes([10, 18, 13, 30, 21, 27, 20, 25, 19, 24, 20, 25])
        for n in range(6, len(data)):
            rows, _ = build_segments(data[:n])
            self.assertEqual((rows[0]["status"], rows[0]["reason"]), ("candidate", "await_reverse_fractal"))
            self.assertIsNone(rows[0]["confirmed_at"])
        rows, events = build_segments(data)
        first = rows[0]
        self.assertEqual((first["boundary_case"], first["end_price"], first["status"]), (2, 30, "confirmed"))
        self.assertEqual(first["confirmed_at"], data[10]["confirmed_at"])
        self.assertEqual(first["reverse_feature_ids"], [["bi6"], ["bi8"], ["bi10"]])
        self.assertEqual(first["stroke_ids"], ["bi0", "bi1", "bi2"])
        self.assertTrue({s for group in first["feature_ids"] + first["reverse_feature_ids"] for s in group}
                        <= set(first["parent_ids"]))
        self.assertEqual([e["reason"] for e in events if e["object_id"] == first["id"]],
                         ["three_overlap", "await_reverse_fractal", "reverse_fractal"])
        self.assertGreater(min(s["low"] for s in data[3:]), 18)
        next_seed = next(e for e in events if e["object_id"] == rows[1]["id"] and e["reason"] == "three_overlap")
        self.assertEqual(next_seed["previous_segment_id"], first["id"])
        self.assertIn(first["id"], next_seed["parent_ids"])
        self.assertNotIn(next_seed["object_id"], first["parent_ids"])
        self.assertTrue(set(first["evidence_ids"]) <= set(next_seed["evidence_ids"]))
        self.assertEqual(next_seed["available_at"], first["confirmed_at"])

    def test_breached_boundary_revoked_and_no_conflicting_confirmation_e25(self):
        data = strokes([10, 18, 13, 30, 21, 27, 20, 31, 25])
        rows, events = build_segments(data)
        revoked = [e for e in events if e["status"] == "revoked"]
        self.assertEqual([(e["end_price"], e["reason"]) for e in revoked], [(30, "boundary_breached")])
        self.assertEqual((rows[0]["status"], rows[0]["reason"], rows[0]["end_price"]),
                         ("candidate", "extending", 31))
        self.assertEqual(revoked[0]["revision_available_at"], data[6]["confirmed_at"])
        extended = strokes([10, 18, 13, 30, 21, 27, 20, 31, 25, 35, 29, 33, 27])
        rows, later_events = build_segments(extended)
        self.assertEqual((rows[0]["status"], rows[0]["end_price"], rows[0]["boundary_case"]),
                         ("confirmed", 35, 1))
        self.assertEqual(events, later_events[:len(events)])

    def test_e26_endpoint_differs_from_extreme(self):
        rows, _ = build_segments(strokes([10, 28, 12, 22, 11, 25, 15, 23, 14]))
        first = rows[0]
        self.assertEqual((first["end_price"], first["high"], first["status"]), (25, 28, "confirmed"))

    def test_contained_feature_keeps_members_and_extreme_owner(self):
        # bi3 contains bi5. Under the rising hypothesis the high comes from
        # bi3 and the low from bi5, so the boundary remains the start of bi3.
        rows, _ = build_segments(strokes([10, 17, 12, 23, 14, 21, 15, 20, 13]))
        first = rows[0]
        self.assertEqual(first["feature_ids"], [["bi1"], ["bi3", "bi5"], ["bi7"]])
        self.assertEqual((first["end_price"], first["end_at"]), (23, strokes([10, 17, 12, 23])[2]["end_at"]))
