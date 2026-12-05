import unittest

from server.cycle_metrics import cycle_metrics


D1, D2, D3, D4, D5, D6, D7 = [f"2026-11-{n}" for n in (16, 17, 18, 19, 20, 23, 24)]
SYMBOL = "601398.SH"


def trade(seq, day, side, qty, price, fees="0", *, strategy="缠论", at="10:00:00"):
    return {"seq": seq, "id": f"fill-{seq}", "symbol": SYMBOL, "date": day, "time": at,
            "payload": {"symbol": SYMBOL, "date": day, "time": at, "side": side, "quantity": qty,
                        "price": str(price), "fees": fees, "strategy": strategy}}


def marks(pairs):
    return {day: {"price": price, "source": "日线归档", "taskId": "r1", "evidence": "e1",
                  "priceBasis": "unadjusted", "currency": "CNY"} for day, price in pairs}


class CycleMetricsTests(unittest.TestCase):
    def test_add_reduce_and_sell_all_in_execution_order_and_intraday_reserve(self):
        rows = [trade(1, D1, "buy", 100, 10, "2"), trade(2, D2, "buy", 50, 12, "1"),
                trade(3, D2, "sell", 25, 16, "3"), trade(4, D3, "sell", 125, 9, "2")]
        # The same-day tie is determined by ledger seq. No price is needed once closed.
        quotes = marks([(D1, 11), (D2, 10)])
        view = cycle_metrics(reversed(rows), quotes, [D1, D2, D3, D4], as_of=D4, calendar_source="SSE fixture")
        total, dd = view["totals"], view["drawdown"]
        self.assertEqual(view["status"], "complete")
        self.assertEqual(view["period"], {"start": D1, "end": D3})
        self.assertEqual(view["tradeIds"], ["fill-1", "fill-2", "fill-3", "fill-4"])
        self.assertEqual((total["buyAmount"], total["sellAmount"], total["fees"], total["netCashFlow"]),
                         (1600, 1525, 8, -83))
        self.assertEqual((total["pnl"], total["realized"], total["returnPct"], total["holdingDays"]),
                         (-83, -83, -5.1875, 2))
        self.assertEqual(dd["initialReserve"], 1603)  # reached after buying, before selling, on D2
        self.assertEqual([p["equity"] for p in view["equityPath"]], [1701, 1647, 1520])
        self.assertEqual((dd["maxPct"], dd["peakDate"], dd["peakBasis"], dd["troughDate"]),
                         (round(18100 / 1701, 4), D1, "close", D3))
        self.assertEqual(view["equityPath"][1]["mark"]["evidence"], "e1")
        self.assertEqual(view["calendarSource"], "SSE fixture")
        partial = cycle_metrics(rows, quotes, [D1, D2], as_of=D2)
        self.assertEqual(partial["totals"]["quantity"], 125)
        self.assertEqual(partial["totals"]["realized"], 129.83)
        self.assertEqual(partial["totals"]["pnl"], 44)
        self.assertEqual(partial["totals"]["holdingPeriods"], [{"start": D1, "end": D2, "closed": False}])

    def test_strategy_costs_exposure_union_and_flat_gaps(self):
        rows = [trade(1, D1, "buy", 100, 5, "1"), trade(2, D2, "buy", 100, 7, "1", strategy="海龟"),
                trade(3, D3, "sell", 100, 6, "1"), trade(4, D4, "sell", 100, 8, "1", strategy="海龟"),
                trade(5, D6, "buy", 20, 9), trade(6, D7, "sell", 20, 10)]
        quotes = marks([(D1, 5), (D2, 7), (D3, 6), (D6, 9)])
        view = cycle_metrics(rows, quotes, [D1, D2, D3, D4, D5, D6, D7], as_of=D7)
        strat = {s["strategy"]: s for s in view["strategies"]}
        self.assertEqual((strat["缠论"]["realized"], strat["海龟"]["realized"]), (118, 98))
        self.assertEqual((strat["缠论"]["holdingDays"], strat["海龟"]["holdingDays"], view["totals"]["holdingDays"]),
                         (3, 2, 4))
        self.assertEqual(view["totals"]["holdingPeriods"], [{"start": D1, "end": D4, "closed": True},
                                                           {"start": D6, "end": D7, "closed": True}])
        self.assertEqual(view["totals"]["pnl"], 216)
        flat = view["equityPath"][4]
        self.assertEqual((flat["date"], flat["quantity"], flat["marketValue"], flat["equity"]), (D5, 0, 0, 1398))
        self.assertEqual(view["drawdown"]["status"], "complete")

    def test_missing_held_day_or_suspension_invalidates_drawdown_but_final_cash_is_known(self):
        rows = [trade(1, D1, "buy", 10, 5), trade(2, D4, "sell", 10, 6)]
        quotes = marks([(D1, 5.4), (D3, 5)])
        for invalid in [None, {"source": "停牌公告", "status": "suspended", "price": 5},
                        {"price": 5, "source": "分钟归档", "kind": "minute"},
                        {"price": 5, "source": "前复权", "priceBasis": "qfq"},
                        {"price": 5}, {"price": "NaN", "source": "异常"},
                        {"price": 5, "date": D1, "source": "滞后行情"}]:
            with self.subTest(invalid=invalid):
                view = cycle_metrics(rows, {**quotes, D2: invalid}, [D1, D2, D3, D4], as_of=D4)
                self.assertEqual(view["status"], "incomplete")
                self.assertIsNone(view["equityPath"][1]["equity"])
                self.assertIsNone(view["drawdown"]["maxPct"])
                self.assertIsNone(view["drawdown"]["peakDate"])
                self.assertEqual((view["totals"]["pnl"], view["totals"]["returnPct"]), (10, 20))
        still_open = cycle_metrics(rows, quotes, [D1, D2], as_of=D2)
        self.assertIsNone(still_open["totals"]["pnl"])
        self.assertEqual(still_open["totals"]["realized"], 0)

    def test_unknown_or_contradictory_calendar_and_initial_loss(self):
        rows = [trade(1, D1, "buy", 5, 10), trade(2, D3, "sell", 5, 8)]
        quotes = marks([(D1, 9), (D2, 8)])
        for calendar in [None, [], [D1, D3]]:
            with self.subTest(calendar=calendar):
                view = cycle_metrics(rows, quotes, calendar, as_of=D3)
                self.assertEqual(view["drawdown"]["status"], "incomplete")
                self.assertIsNone(view["drawdown"]["maxPct"])
                self.assertEqual(view["totals"]["pnl"], -10)
        dd = cycle_metrics(rows, quotes, [D1, D2, D3], as_of=D3)["drawdown"]
        self.assertEqual((dd["initialReserve"], dd["maxPct"], dd["peakDate"], dd["peakBasis"], dd["troughDate"]),
                         (50, 20, D1, "opening_reserve", D2))

    def test_incomplete_older_ledger_never_guess_cost_or_assign_other_strategy_inventory(self):
        orphan = trade(2, D2, "sell", 40, 7, strategy="其他")
        older = trade(1, D1, "buy", 100, 5)
        for rows, complete in [([older, orphan], True), ([orphan], True), ([older], False),
                               ([], False), ([{**older, "payload": {"date": D1}}], True),
                               ([older, older], True)]:
            with self.subTest(rows=rows, complete=complete):
                view = cycle_metrics(rows, {}, [], as_of=D3, ledger_complete=complete)
                self.assertEqual(view["status"], "incomplete")
                self.assertIsNone(view["drawdown"]["initialReserve"])
                self.assertIsNone(view["totals"]["realized"])
                self.assertIsNone(view["totals"]["holdingDays"])

    def test_no_execution_or_only_future_trades_have_no_return_or_drawdown(self):
        for rows in [[], [trade(1, D2, "buy", 10, 5)]]:
            view = cycle_metrics(rows, {}, None, as_of=D1)
            self.assertEqual(view["status"], "no_trades")
            self.assertEqual(view["totals"]["buyAmount"], 0)
            self.assertEqual(view["totals"]["pnl"], 0)
            self.assertIsNone(view["totals"]["returnPct"])
            self.assertEqual(view["equityPath"], [])
            self.assertEqual(view["drawdown"]["status"], "not_applicable")
            self.assertIsNone(view["drawdown"]["maxPct"])
