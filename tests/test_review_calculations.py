import unittest

from server.review_calculations import evaluate, replay

D = [f"2026-11-{day:02d}" for day in (16, 17, 18, 19, 20, 23, 24)]
SYMBOL = "600519.SH"


def task(method="chan-theory"):
    return {
        "id": "r1",
        "status": "succeeded",
        "input": {
            "symbol": SYMBOL,
            "date": D[3],
            "mode": "offline",
            "workflowId": method,
        },
        "config": {"workflow": {"id": method, "version": "1.0.0"}},
    }


def prices(last, symbol=SYMBOL):
    return {
        "evidence": "e1",
        "symbol": symbol,
        "source": "离线合成样本",
        "currency": "CNY",
        "priceBasis": "unadjusted",
        "asOf": D[last],
        "bars": [
            {
                "date": day,
                "open": 10 + i,
                "close": 10 + i,
                "high": 11 + i,
                "low": 9 + i,
                "volume": 1000,
                "adjFactor": 1,
            }
            for i, day in enumerate(D[: last + 1])
        ],
    }


def signal(direction="bullish"):
    return {
        "id": "s1",
        "label": "确认观察",
        "direction": direction,
        "confirmedAt": D[2],
        "date": D[0],
        "invalidation": "失效条件",
        "evidenceIds": ["e1", "private"],
    }


def original(method="chan-theory", direction="bullish"):
    payload = {
        "method": method,
        "asOf": D[3],
        "version": "1.0.0",
        "symbol": SYMBOL,
        "signals": [signal(direction)],
        "summary": "未来摘要",
        "details": {"future": D[-1]},
        "observations": [
            {
                "date": D[0],
                "label": "已知",
                "detail": "当日",
                "value": 3,
                "unit": "%",
                "forward1Pct": 123,
            }
        ],
        "overlays": [
            {
                "id": "l1",
                "kind": "line",
                "label": "笔",
                "points": [{"date": D[0], "price": 10}, {"date": D[1], "price": 11}],
                "confirmedAt": D[2],
                "evidenceIds": ["e1"],
            }
        ],
    }
    return {
        "series": [prices(3)],
        "extensions": [
            {"tool": "study", "evidence": "e3", "inputs": ["e1"], "payload": payload}
        ],
    }


def constraints():
    return {
        "symbol": SYMBOL,
        "asOf": D[-1],
        "from": D[0],
        "source": "离线合成样本",
        "complete": True,
        "sessions": [
            {"date": date, "upper": 25, "lower": 5, "suspended": False} for date in D
        ],
    }


def run(evidence=None, verification=None, limit=None, cursor=None, horizon=1):
    return evaluate(
        task(),
        evidence or original(),
        verification or {"series": [prices(6)]},
        cursor or D[-1],
        horizon,
        3,
        5,
        limit if limit is not None else constraints(),
    )


class ReviewCalculationsTest(unittest.TestCase):
    def test_signal_source_and_availability_must_match_the_saved_workflow(self):
        evidence = original()
        saved = evidence["extensions"][0]["payload"]
        for bad in (
            {"symbol": "000001.SZ"},
            {"method": "dragon-tiger"},
            {"version": "0.1"},
        ):
            evidence["extensions"].append(
                {"tool": "other", "evidence": "e9", "payload": {**saved, **bad}}
            )
        saved["observations"].append(
            {
                "date": D[0],
                "confirmedAt": D[3],
                "label": "延迟披露",
                "detail": "稍后可见",
                "unit": "%",
                "value": 11,
            }
        )
        early = replay(task(), evidence, D[2])
        self.assertEqual(early["priceSeries"][0]["asOf"], D[2])
        self.assertEqual(len(early["signals"]), 1)
        self.assertNotIn("延迟披露", str(early["observations"]))
        self.assertIn("延迟披露", str(replay(task(), evidence, D[3])["observations"]))

    def test_adjusted_observations_use_both_endpoint_factors_and_preserve_raw_direction(
        self,
    ):
        source = original(direction="bearish")
        start, end = source["series"][0]["bars"][2:4]
        start["adjFactor"], end["adjFactor"] = 2, 3
        end["close"] = start["close"] * 0.95
        row = run(evidence=source)["rows"][0]
        self.assertAlmostEqual(row["observedPct"], -5)
        self.assertAlmostEqual(row["adjustedObservedPct"], 42.5)
        self.assertTrue(row["directionCorrect"])
        end["close"] = start["close"]
        self.assertIsNone(run(evidence=source)["rows"][0]["directionCorrect"])

    def test_trading_constraints_cannot_cross_symbols_and_zero_fees_allow_prices_on_the_other_limit(
        self,
    ):
        cap = constraints()
        cap["sessions"][3]["lower"] = 13
        cap["sessions"][4]["upper"] = 14
        row = evaluate(
            task(), original(), {"series": [prices(6)]}, D[-1], 1, 0, 0, cap
        )["rows"][0]
        self.assertAlmostEqual(row["scenarioPct"], 100 * (14 / 13 - 1))
        cap["symbol"] = "000001.SZ"
        self.assertIsNone(run(limit=cap)["rows"][0]["scenarioPct"])
        cap["symbol"] = SYMBOL
        cap["complete"] = False
        self.assertIsNone(run(limit=cap)["rows"][0]["scenarioPct"])
        cap["complete"] = True
        cap["sessions"][3]["upper"] = 13
        self.assertIsNone(run(limit=cap)["rows"][0]["scenarioPct"])

    def test_incremental_market_and_method_events_do_not_expose_unconfirmed_references(
        self,
    ):
        source = original()
        source["markets"] = [
            {
                "evidence": "e4",
                "market": {
                    "kind": "breadth",
                    "data": {
                        "points": [
                            {"date": D[0], "stats": {"advancePct": 55}},
                            {"date": D[1], "stats": None},
                            {"date": D[3], "stats": {"advancePct": 99}},
                        ]
                    },
                },
            }
        ]
        source["comparisons"] = [
            {"evidence": "e5", "comparison": {"query": {"asOf": D[3]}}}
        ]
        source["extensions"].append({"evidence": "e6", "asOf": D[1], "payload": {}})
        study = source["extensions"][0]["payload"]
        study["signals"][0]["evidenceIds"] = ["e1", "e4", "e5", "e6"]
        study["signals"].append({**signal(), "date": D[3]})
        study["overlays"].append(
            {**study["overlays"][0], "points": [{"date": D[3], "price": 15}]}
        )
        view = replay(task(), source, D[2])
        self.assertEqual(len(view["signals"]), 1)
        self.assertEqual(view["signals"][0]["evidenceIds"], ["e1", "e4", "e6"])
        self.assertEqual(len(view["overlays"]), 1)
        self.assertEqual(
            [p["value"] for p in view["observations"] if p["label"] == "市场上涨占比"],
            [55, None],
        )
        self.assertFalse(
            replay({**task(), "status": "failed"}, source, D[3])["reportAvailable"]
        )

    def test_execution_requires_bounds_slipped_price_and_an_unbroken_factor_series(
        self,
    ):
        for field, value in (
            ("high", 12),
            ("open", None),
            ("adjFactor", None),
            ("volume", 0),
        ):
            source = original()
            source["series"][0]["bars"][3][field] = value
            row = run(evidence=source)["rows"][0]
            self.assertIsNone(row["scenarioPct"])
            self.assertIsNotNone(row["observedPct"])
        for cursor, horizon, fee in (("2026-02-31", 1, 3), (D[3], 0, 3), (D[3], 1, -2)):
            with self.assertRaises(ValueError):
                evaluate(task(), original(), {}, cursor, horizon, fee, 1, {})

    def test_replay_hides_future_content_and_clips_price_evidence_before_the_report(
        self,
    ):
        source = original()
        early = replay(task(), source, D[1])
        self.assertFalse(early["reportAvailable"])
        self.assertEqual(early["signals"], [])
        self.assertEqual(early["overlays"], [])
        self.assertEqual([b["date"] for b in early["priceSeries"][0]["bars"]], D[:2])
        for future in ("未来摘要", "forward1Pct", D[-1], "private"):
            self.assertNotIn(future, str(early))
        available = replay(task(), source, D[2])
        self.assertEqual(len(available["overlays"]), 1)
        self.assertEqual(available["signals"][0]["evidenceIds"], ["e1"])
        self.assertTrue(replay(task(), source, D[3])["reportAvailable"])
        self.assertEqual(source, original())

    def test_raw_observation_and_tplus1_scenario_have_different_dates(self):
        result = run()
        row = result["rows"][0]
        self.assertEqual(row["status"], "matured")
        self.assertEqual((row["entryDate"], row["exitDate"]), (D[2], D[3]))
        self.assertAlmostEqual(row["observedPct"], (13 / 12 - 1) * 100)
        self.assertEqual(
            (row["scenarioEntryDate"], row["scenarioExitDate"]), (D[3], D[4])
        )
        self.assertAlmostEqual(
            row["scenarioPct"],
            (14 * (1 - 0.0005) * (1 - 0.0003) / (13 * (1 + 0.0005) * (1 + 0.0003)) - 1)
            * 100,
        )
        self.assertEqual(result["summary"]["simulated"], 1)

    def test_pending_observation_and_simulation_never_use_future_bars(self):
        pending = run(cursor=D[2])["rows"][0]
        self.assertEqual(pending["status"], "pending")
        self.assertIsNone(pending["observedPct"])
        self.assertIsNone(pending["exitDate"])
        available = run(cursor=D[3])["rows"][0]
        self.assertIsNotNone(available["observedPct"])
        self.assertIsNone(available["scenarioPct"])

    def test_price_limits_suspensions_unknowns_and_sell_observations_do_not_assume_fills(
        self,
    ):
        for day, field, value in (
            (3, "upper", 13),
            (4, "lower", 14),
            (3, "suspended", True),
            (3, "suspended", None),
            (3, "upper", None),
        ):
            cap = constraints()
            cap["sessions"][day][field] = value
            row = run(limit=cap)["rows"][0]
            self.assertEqual(row["status"], "matured")
            self.assertIsNone(row["scenarioPct"])
            self.assertTrue(row["reason"])
        self.assertIsNone(run(limit={})["rows"][0]["scenarioPct"])
        bearish = run(evidence=original(direction="bearish"))["rows"][0]
        self.assertFalse(bearish["directionCorrect"])
        self.assertIsNone(bearish["scenarioPct"])
        verification = prices(6)
        verification["bars"][4]["adjFactor"] = 2
        self.assertIsNone(
            run(verification={"series": [verification]})["rows"][0]["scenarioPct"]
        )

    def test_missing_maturity_price_or_basis_does_not_replace_it_with_other_prices(
        self,
    ):
        e = original()
        e["series"][0]["bars"][3]["close"] = None
        self.assertEqual(run(evidence=e)["rows"][0]["status"], "unavailable")
        future = prices(6)
        future["priceBasis"] = "qfq"
        row = run(verification={"series": [future]}, horizon=2)["rows"][0]
        self.assertIsNone(row["observedPct"])
        self.assertIsNone(row["scenarioPct"])

    def test_rotation_rebuilds_mature_basket_and_benchmark_with_matching_codes(self):
        root = task("sector-rotation")
        root["input"].update(symbol="A股市场", date=D[2])

        def market(days, order):
            sectors = [{"code": str(i), "name": str(i)} for i in order]
            rows = [
                {
                    "date": D[i],
                    "top": list(range(5)),
                    "close": [100 + (i * 10 if s != 5 else -i * 10) for s in order],
                    "forward1Pct": 999,
                }
                for i in days
            ]
            return {
                "evidence": "e1",
                "market": {
                    "kind": "rotation",
                    "data": {"source": "fixture", "sectors": sectors, "days": rows},
                },
            }

        saved = original("sector-rotation", "neutral")
        saved["series"] = []
        saved["markets"] = [market([2], [0, 1, 2, 3, 4, 5])]
        saved["extensions"][0]["payload"]["symbol"] = "A股市场"
        verified = {"markets": [market([3, 4], [5, 4, 3, 2, 1, 0])]}
        row = evaluate(root, saved, verified, D[4], 1, 3, 5, {})["rows"][0]
        self.assertEqual(row["status"], "matured")
        self.assertAlmostEqual(row["observedPct"], 100 * (130 / 120 - 1))
        self.assertGreater(row["excessPp"], 0)
        self.assertEqual(row["memberCount"], 5)
        self.assertEqual(row["benchmarkCount"], 6)
        self.assertIsNone(row["scenarioPct"])
        self.assertNotIn("999", str(replay(root, saved, D[2])))

    def test_later_snapshot_extends_but_never_backfills_the_original_research(self):
        source = original()
        source["series"][0]["bars"].pop(3)
        result = run(evidence=source)
        self.assertEqual(result["rows"][0]["status"], "unavailable")
        neutral = run(evidence=original(direction="neutral"))
        self.assertIsNone(neutral["rows"][0]["directionCorrect"])

    def test_apart_snapshots_cannot_turn_a_monthly_gap_into_one_quoted_session(self):
        source = original()
        source["extensions"][0]["payload"]["signals"][0]["confirmedAt"] = D[3]
        next_month = prices(0)
        next_month["bars"][0]["date"] = "2026-12-21"
        row = run(
            evidence=source,
            verification={"series": [next_month]},
            limit={},
            cursor="2026-12-22",
        )["rows"][0]
        self.assertIsNone(row["observedPct"])
        self.assertEqual(row["status"], "unavailable")

    def test_age_and_coverage_affect_direction_and_factor_aware_observations(self):
        source = original()
        source["series"][0]["bars"][3]["adjFactor"] = 1.2
        row = run(evidence=source)["rows"][0]
        self.assertTrue(row["factorChanged"])
        self.assertAlmostEqual(row["adjustedObservedPct"], 100 * (13 * 1.2 / 12 - 1))
        verify = prices(6)
        verify["bars"][4]["volume"] = 0
        self.assertIsNone(
            run(verification={"series": [verify]})["rows"][0]["scenarioPct"]
        )
        self.assertIsNone(run(horizon=5)["summary"]["meanObservedPct"])
