import unittest
from datetime import date
from pathlib import Path

from market_research.data import load_snapshot
from market_research.experiment import STARTS, calculate
from market_research.geometry import PriceBar
from market_research.morphology import analyze_stroke_structure
from server.chanlun.chart import chart_layers
from server.chanlun.engine import LIBRARY_VERSIONS, RULE_VERSION
from server.chanlun.projection import method_result
from server.chanlun.snapshot import daily_snapshot

ARCHIVE = (
    Path(__file__).resolve().parents[2] / ".research/market-research/icbc-20261202/snapshot.json"
)


class MonitorProjectionTest(unittest.TestCase):
    def test_saved_rules_are_explicit_and_do_not_change_the_new_default(self):
        day = date(2026, 1, 6)
        series = {"symbol": "fixture", "evidence": "e1", "priceBasis": "raw", "bars": []}
        for version in LIBRARY_VERSIONS:
            old = daily_snapshot(series, day, rule_version=version)
            self.assertEqual(old["rule_version"], version)
            self.assertNotIn("stroke_centers", old)
        self.assertEqual(daily_snapshot(series, day)["rule_version"], RULE_VERSION)

    @unittest.skipUnless(ARCHIVE.is_file(), "requires the frozen ICBC daily archive")
    def test_icbc_monitor_and_research_agree_on_all_five_starts(self):
        data = load_snapshot(ARCHIVE)
        for group, start in STARTS.items():
            with self.subTest(group=group):
                bars = [b for b in data.bars if b.date >= start]
                expected = calculate([PriceBar(b.date, b.high, b.low) for b in bars])
                stroke = analyze_stroke_structure(
                    expected["strokes"], active_chain_start=expected["active_chain_start"]
                )
                expected.update(stroke_centers=stroke["centers"], stroke_moves=stroke["moves"])
                series = {
                    "symbol": "601398.SH",
                    "evidence": "icbc",
                    "priceBasis": "hfq:raw*adj_factor",
                    "bars": [
                        {
                            "date": b.date,
                            **{k: str(getattr(b, k)) for k in ("open", "high", "low", "close")},
                        }
                        for b in bars
                    ],
                }
                snap = daily_snapshot(series, date(2026, 12, 2))
                for layer in (
                    "strokes",
                    "segments",
                    "centers",
                    "moves",
                    "stroke_centers",
                    "stroke_moves",
                ):
                    self.assertEqual(
                        [
                            (o["id"], o["start"], o["end"], o["status"], o["confirmed_at"])
                            for o in expected[layer]
                        ],
                        [
                            (
                                o["id"],
                                o["start"],
                                o["end"],
                                o["monitor_status"],
                                o["confirmed_at"] and o["confirmed_at"][:10],
                            )
                            for o in snap[layer]
                        ],
                    )
                if group == "A":
                    rows = [
                        r
                        for r in chart_layers(snap)
                        if r["endpointAt"] >= "2025-12-31" and r["level"] == 0
                    ]
                    (center,) = [r for r in rows if r["group"] == "centers"]
                    (move,) = [r for r in rows if r["group"] == "moves"]
                    self.assertEqual(
                        (center["basis"]["zd"], center["basis"]["zg"]), ("18.14924", "19.37554")
                    )
                    self.assertEqual(
                        (move["status"], move["confirmedAt"], len(move["points"])),
                        ("candidate", None, 2),
                    )
                    self.assertIn(center["id"], {o["id"] for o in method_result(snap)["overlays"]})
