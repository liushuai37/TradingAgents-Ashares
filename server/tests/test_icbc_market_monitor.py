"""Acceptance check against the published ICBC baseline when its licensed data is installed."""
import unittest
from collections import Counter
from datetime import date
from decimal import Decimal

from server.market_experiments import experiment, observed, stock_experiments


SYMBOL = "601398.SH"
SNAPSHOT = "63a51c05a5efc8672d99f6bfa219b545934cfaa6ae85dc94c38b5e8c22685a27"
AS_OF = date(2026, 12, 2)

# Published end-of-period figures from develop's docs/icbc-experiment.md.
# (first quoted day, bars, merged bars, confirmed strokes, forming strokes, pending segments)
BASELINE = {
    "A": ("2006-10-27", 4863, 3115, 217, 2, 4),
    "B": ("2010-01-04", 4094, 2553, 173, 2, 4),
    "C": ("2015-01-05", 2895, 1885, 130, 2, 3),
    "D": ("2020-01-02", 1676, 1095, 76, 2, 1),
    "E": ("2025-01-02", 464, 333, 17, 2, 1),
}


class IcbcMarketMonitorTest(unittest.TestCase):
    def setUp(self):
        runs = stock_experiments(SYMBOL, SNAPSHOT, "chan-l0-strict/1", AS_OF)["experiments"]
        if not runs:
            self.skipTest("Install the original ICBC input's format-1 experiment to verify its results")
        self.assertEqual(runs[0]["snapshotId"], SNAPSHOT)
        self.run_id = runs[0]["runId"]

    def test_published_baseline_and_point_in_time_observations(self):
        run = self.run_id
        manifest = experiment(SYMBOL, run)
        self.assertEqual(len(manifest["days"]), 4863)
        self.assertEqual(manifest["days"][0], "2006-10-27")
        self.assertEqual(manifest["days"][-1], AS_OF.isoformat())
        for group, baseline in BASELINE.items():
            with self.subTest(group=group):
                result = observed(SYMBOL, run, group)
                strokes = Counter(row["status"] for row in result["strokes"])
                self.assertEqual(
                    (result["bars"][0]["date"], len(result["bars"]), len(result["merged"]),
                     strokes["confirmed"], strokes["forming"], len(result["segments"])),
                    baseline,
                )
                self.assertEqual(result["bars"][-1]["date"], AS_OF.isoformat())
                self.assertFalse(any(row["status"] == "confirmed" for row in result["segments"]))
                self.assertEqual(result["centers"], [])

        first = observed(SYMBOL, run, "A", date.fromisoformat(manifest["days"][0]))
        self.assertEqual([bar["date"] for bar in first["bars"]], ["2006-10-27"])
        self.assertEqual(first["strokes"], [])
        final = observed(SYMBOL, run, "A")
        replay = observed(SYMBOL, run, "A", AS_OF)
        self.assertEqual(final["bars"], replay["bars"])
        self.assertEqual(final["stroke_structure"], replay["stroke_structure"])
        for layer in ("merged", "fractals", "strokes", "segments", "centers"):
            with self.subTest(layer=layer):
                self.assertEqual({row["id"]: row for row in final[layer]},
                                 {row["id"]: row for row in replay[layer]})

    def test_visible_strokes_and_price_overlap_in_222_bar_window(self):
        result = observed(SYMBOL, self.run_id, "A", AS_OF)
        first, last = "2025-12-31", AS_OF.isoformat()
        bars = [bar for bar in result["bars"] if first <= bar["date"] <= last]
        self.assertEqual((len(bars), bars[0]["date"], bars[-1]["date"]), (222, first, last))

        def visible(layer):
            return [row for row in result[layer] if row["start"] <= last and row["end"] >= first]

        strokes = visible("strokes")
        self.assertEqual(len(strokes), 10)
        self.assertEqual((strokes[0]["start"], strokes[0]["end"]), ("2025-12-18", "2026-03-02"))
        self.assertEqual(Counter(s["status"] for s in strokes), {"confirmed": 8, "forming": 2})
        self.assertEqual(
            [(s["start"], s["end"]) for s in strokes if s["status"] == "forming"],
            [("2026-09-02", "2026-09-08"), ("2026-09-08", "2026-11-20")],
        )
        for layer in ("segments", "centers", "moves"):
            with self.subTest(layer=layer):
                self.assertEqual(visible(layer), [])

        overlay = result["stroke_structure"]
        (center,) = [c for c in overlay["centers"] if c["start"] <= last and c["end"] >= first]
        (move,) = [m for m in overlay["moves"] if m["start"] <= last and m["end"] >= first]
        self.assertEqual((center["basis"], center["zd"], center["zg"], center["start"], center["end"]),
                         ("stroke", "18.14924", "19.37554", "2025-07-30", "2026-09-02"))
        self.assertEqual((center["status"], center["confirmed_at"], center["updated_at"]),
                         ("confirmed", "2025-12-23", "2026-10-12"))
        self.assertEqual((move["status"], move["classification"]), ("forming", "undetermined"))
        self.assertIn(center["id"], move["children"])
        confirmed_strokes = {s["id"] for s in result["strokes"] if s["status"] == "confirmed"}
        self.assertTrue(set(center["children"]) <= confirmed_strokes)

        triple = strokes[1:4]
        self.assertEqual(
            [(s["start"], s["end"], s["confirmed_at"]) for s in triple],
            [("2026-03-02", "2026-04-01", "2026-06-16"),
             ("2026-04-01", "2026-05-29", "2026-06-25"),
             ("2026-05-29", "2026-06-12", "2026-07-23")],
        )
        self.assertEqual(max(Decimal(s["low"]) for s in triple), Decimal("17.855955"))
        self.assertEqual(min(Decimal(s["high"]) for s in triple), Decimal("19.248015"))

    def test_stroke_center_only_appears_when_its_third_stroke_is_confirmed(self):
        center_id = "center:L0:stroke:2025-07-30"

        def centers_on(day):
            data = observed(SYMBOL, self.run_id, "A", date.fromisoformat(day))
            return {c["id"]: c for c in data["stroke_structure"]["centers"]}

        self.assertNotIn(center_id, centers_on("2025-12-22"))
        initial = centers_on("2025-12-23")[center_id]
        self.assertEqual(initial["confirmed_at"], "2025-12-23")
        self.assertEqual(initial["end"], "2025-11-20")
        self.assertEqual(len(initial["children"]), 3)
