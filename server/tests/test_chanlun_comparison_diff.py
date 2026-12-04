import unittest

from server.chanlun.comparison_diff import structure_diff


def layer(key, start, end, group="segments", **updates):
    row = {"id": key, "label": group, "group": group, "level": 1, "endpointAt": end,
           "points": [{"date": start, "price": 10}, {"date": end, "price": 13}], "basis": {},
           "status": "confirmed", "availableAt": end, "confirmedAt": end, "revisionAvailableAt": end}
    return {**row, **updates}


class StructureComparisonTest(unittest.TestCase):
    def test_compare_endpoints_across_snapshots_and_exclude_extra_prehistory(self):
        common = "2026-01-06"
        earlier = layer("outside", "2026-01-01", "2026-01-04")
        old = layer("e1:a", "2026-01-03", "2026-01-10")
        new = layer("e2:b", "2026-01-05", "2026-01-10")
        identical = layer("sameshape", "2026-01-11", "2026-01-15")
        diff = structure_diff([old, identical], [earlier, new, {**identical, "id": "other-source"}], common)
        self.assertEqual(diff["counts"], dict(added=0, removed=0, changed=1, unchanged=1))
        self.assertIn("points", diff["items"][0]["fields"])
        self.assertEqual(diff["items"][0]["before"]["start"], old["points"][0]["date"])

    def test_price_status_confirmation_and_center_outer_range(self):
        center = layer("z", "2026-01-01", "2026-01-10", "centers", basis={"dd": "9", "zg": "13.00"})
        same = {**center, "basis": {"dd": "9.0", "zg": "13"}}
        self.assertEqual(structure_diff([center], [same], "2026-01-01")["counts"]["unchanged"], 1)
        other = {**same, "basis": {"dd": "8", "zg": "13"}, "status": "candidate", "confirmedAt": None}
        self.assertEqual(set(structure_diff([center], [other], "2026-01-01")["items"][0]["fields"]),
                         {"basis", "status", "confirmedAt"})

    def test_ambiguous_or_different_levels_remain_separate(self):
        a = layer("a", "2026-01-01", "2026-01-06")
        b = layer("b", "2026-01-01", "2026-01-07")
        other = layer("c", "2026-01-01", "2026-01-09")
        diff = structure_diff([a, b, {**other, "level": 2}], [other], "2026-01-01")
        self.assertEqual(diff["counts"], dict(added=1, removed=3, changed=0, unchanged=0))
