from datetime import datetime, timedelta, timezone
from decimal import Decimal
import unittest

from server.chanlun.centers import LEGACY_RULE, RULE, hierarchy


def children(prices):
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    rows = []
    for i, (a, b) in enumerate(zip(prices, prices[1:])):
        a, b = Decimal(str(a)), Decimal(str(b))
        left = start + timedelta(days=4 * i)
        end = left + timedelta(days=4)
        rows.append({
            "id": f"s{i}", "structural_level": 0, "direction": "up" if b > a else "down",
            "low": min(a, b), "high": max(a, b), "start_price": a, "end_price": b,
            "start_at": left, "endpoint_at": end, "available_at": end, "confirmed_at": end,
            "status": "confirmed", "evidence_ids": [f"k{i}"], "revision": 1,
        })
    return rows


class CenterTests(unittest.TestCase):
    def test_s03_seed_and_retest(self):
        data = children([16, 10, 17, 11, 20, 17])
        [seed] = hierarchy(data[:3])["centers"]
        [closed] = hierarchy(data)["centers"]
        self.assertEqual((seed["zd"], seed["zg"], seed["dd"], seed["gg"]), (11, 16, 10, 17))
        self.assertEqual(seed["seed_type"], "segment_seed")
        self.assertEqual(closed["member_ids"], ["s0", "s1", "s2"])
        self.assertEqual((closed["phase"], closed["departure_id"], closed["retest_id"]), ("closed", "s3", "s4"))
        self.assertEqual(closed["confirmed_at"], data[2]["confirmed_at"])
        self.assertEqual(closed["closed_at"], data[-1]["confirmed_at"])
        self.assertEqual(closed["evidence_ids"], [f"k{i}" for i in range(5)])

    def test_e28_e29_e30(self):
        [zero] = hierarchy(children([10, 13, 9, 10]))["centers"]
        self.assertTrue(zero["zero_width"])
        self.assertEqual((zero["zd"], zero["zg"]), (10, 10))
        self.assertEqual(hierarchy(children([10, 13, 8, 9]))["centers"], [])
        [extended] = hierarchy(children([16, 10, 17, 11, 20, 15.9]))["centers"]
        self.assertEqual((extended["zd"], extended["zg"], extended["gg"]), (11, 16, 20))
        self.assertEqual(len(extended["member_ids"]), 5)
        self.assertEqual(extended["phase"], "active")

    def test_e32_reject_noncontiguous_and_mixed_or_unconfirmed_children(self):
        for changed in ({"start_price": 5}, {"structural_level": 1},
                        {"status": "candidate", "confirmed_at": None}, {"status": "revoked"}):
            rows = children([16, 10, 17, 11])
            rows[1].update(changed)
            self.assertEqual(hierarchy(rows)["centers"], [])

    def test_e31_e39_outer_contact_keeps_expansion_a_hypothesis(self):
        result = hierarchy(children([16, 10, 17, 11, 20, 17, 24, 18]))
        first, second = result["centers"]
        self.assertGreater(second["zd"], first["zg"])
        self.assertEqual(second["dd"], first["gg"])
        [relation] = result["relations"]
        self.assertEqual((relation["kind"], relation["status"]), ("expansion_candidate", "candidate"))
        self.assertFalse(any(m["type"].startswith("trend_") for m in result["moves"]))
        self.assertFalse(any(c["structural_level"] == 2 for c in result["centers"]))

    def test_recursion_uses_only_connected_completed_moves_and_stops(self):
        rows = children([100, 84, 97, 93, 109, 97, 107, 97, 110,
                         96, 97, 90, 102, 97, 114, 106, 114, 98])
        result = hierarchy(rows)
        moves = {r["id"]: r for r in result["moves"]}
        [upper] = [z for z in result["centers"] if z["structural_level"] == 2]
        self.assertEqual(upper["seed_type"], "completed_move_seed")
        seed = [moves[key] for key in upper["seed_ids"]]
        self.assertTrue(all(m["status"] == "confirmed" and m["structural_level"] == 1 for m in seed))
        self.assertEqual([(m["start_price"], m["end_price"]) for m in seed], [(100, 109), (109, 96), (96, 114)])
        self.assertEqual(seed[0]["endpoint_at"], seed[1]["start_at"])
        self.assertEqual(seed[1]["endpoint_at"], seed[2]["start_at"])
        self.assertEqual(upper["confirmed_at"], max(r["confirmed_at"] for r in seed))
        self.assertEqual(max(c["structural_level"] for c in hierarchy(rows, max_level=1)["centers"]), 1)

    def test_same_direction_moves_break_recursive_seed_without_losing_their_lower_level(self):
        rows = children([16, 10, 17, 11, 20, 17, 24, 18, 25, 22, 27, 20,
                         29, 18, 24, 16, 21, 12, 17, 10, 19, 11])
        current = hierarchy(rows)
        legacy = hierarchy(rows, rule_version=LEGACY_RULE)
        lower = [move for move in current["moves"] if move["status"] == "confirmed"]
        self.assertEqual([(m["start_price"], m["end_price"]) for m in lower], [(16, 20), (20, 25), (25, 16)])
        self.assertEqual([r["id"] for r in lower],
                         [r["id"] for r in legacy["moves"] if r["structural_level"] == 1 and r["status"] == "confirmed"])
        self.assertFalse(any(c["structural_level"] > 1 for c in current["centers"]))
        [legacy_center] = [c for c in legacy["centers"] if c["structural_level"] == 2]
        self.assertEqual(legacy_center["seed_ids"], [r["id"] for r in lower])
        for output, version in ((current, RULE), (legacy, LEGACY_RULE)):
            self.assertTrue(all(r["rule_version"] == version for layer in output.values() for r in layer))

    def test_later_outer_contact_cannot_backdate_a_completed_partition_to_seed(self):
        rows = children([40, 29, 40, 37, 48, 43, 49, 47, 50, 40, 48, 39, 43])
        when_seeded = hierarchy(rows[:7])
        self.assertEqual(when_seeded["relations"][0]["kind"], "separated_up")
        self.assertTrue(all(m["status"] == "candidate" for m in when_seeded["moves"]))
        final = hierarchy(rows)
        self.assertEqual(final["relations"][0]["kind"], "expansion_candidate")
        first = final["moves"][0]
        self.assertEqual(first["confirmed_at"], final["centers"][1]["closed_at"])
        self.assertGreater(first["confirmed_at"], final["centers"][1]["confirmed_at"])
        self.assertTrue(all(m["status"] != "confirmed" or m["id"] != first["id"]
                            for m in hierarchy(rows[:-1])["moves"]))
