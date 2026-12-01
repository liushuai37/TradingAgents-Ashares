from datetime import datetime, timedelta, timezone
from decimal import Decimal
import unittest

from server.chanlun.strokes import build_strokes


def fx(index, price, kind, confirmed=True):
    endpoint = datetime(2026, 1, 1, tzinfo=timezone.utc) + timedelta(days=index)
    return {"id": f"fx{index}", "kind": kind, "price": Decimal(price), "endpoint_at": endpoint,
            "center_index": index, "status": "confirmed" if confirmed else "candidate",
            "confirmed_at": endpoint + timedelta(days=2) if confirmed else None, "evidence_ids": [f"K{index}"]}


class StrokesTests(unittest.TestCase):
    def test_independent_window_and_price_order_e16_e17_e20(self):
        first = fx(1, 10, "bottom")
        for invalid in (fx(4, 13, "top"), fx(5, 9, "top"), fx(5, 10, "top"), fx(5, 13, "top", False)):
            with self.subTest(invalid=invalid):
                self.assertEqual(build_strokes([first, invalid]), ([], []))
        end = fx(5, 14, "top")
        rows, _ = build_strokes([first, fx(4, 13, "top"), end])
        self.assertEqual((rows[0]["status"], rows[0]["start_fx"], rows[0]["end_fx"]),
                         ("candidate", "fx1", "fx5"))
        self.assertEqual(rows[0]["available_at"], end["confirmed_at"])

    def test_revise_tail_replace_same_price_and_freeze_on_counterstroke(self):
        points = [fx(1, 10, "bottom"), fx(5, 18, "top"), fx(7, 17, "top"),
                  fx(9, 19, "top"), fx(11, 19, "top"), fx(14, 13, "bottom"), fx(15, 12, "bottom")]
        rows, events = build_strokes(points)
        first, tail = rows
        self.assertEqual([e["end_fx"] for e in events if e["object_id"] == first["id"]],
                         ["fx5", "fx9", "fx11", "fx11"])
        self.assertEqual((first["confirmed_at"], first["end_fx"], tail["start_fx"], first["end_at"]),
                         (points[-1]["confirmed_at"], "fx11", "fx11", points[4]["endpoint_at"]))
        self.assertEqual(first["status"], "confirmed")
        self.assertEqual(tail["status"], "candidate")
        self.assertEqual(tail["direction"], "down")
        self.assertIn("K15", first["evidence_ids"])
        self.assertEqual(first["parent_ids"], ["fx1", "fx11", "fx15"])
        for n in range(len(points) + 1):
            _, past = build_strokes(points[:n])
            self.assertEqual(past, events[:len(past)])

    def test_first_anchor_prefers_more_extreme_and_equal_later(self):
        rows, _ = build_strokes([fx(1, 10, "bottom"), fx(4, 9, "bottom"), fx(6, 9, "bottom"),
                                 fx(7, 11, "bottom"), fx(10, 14, "top")])
        self.assertEqual((rows[0]["start_fx"], rows[0]["low"]), ("fx6", Decimal(9)))
