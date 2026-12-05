"""Reconstruct one session's actual trades and RMB end-of-day equity from frozen inputs."""
from collections.abc import Mapping
from dataclasses import dataclass, field
from datetime import date, time
from decimal import Decimal, InvalidOperation

from fastapi import HTTPException

from .portfolio import Holding, UNASSIGNED_STRATEGY, rounded
from .portfolio_distributions import merge_movements


ZERO = Decimal(0)
METHOD = {
    "currency": "CNY",
    "cost": "按策略移动平均成本，买入费用计入成本，卖出费用扣减回款。",
    "returnPct": "（成交净现金流＋期末持仓市值）÷累计买入成交额×100%。买入成交额不含费用。",
    "holdingDays": "各有仓区间按开仓日至清仓日或截止日的自然日差累计。汇总取各策略有仓区间的并集。",
    "drawdown": "开仓前准备金等于逐笔累计净现金流的最大缺口。日末权益等于准备金、累计净现金流和当日人民币未复权持仓市值之和。最大回撤为从开仓前准备金或其后日末高点到随后日末低点的最大跌幅。",
    "marks": "持仓日使用当日可核验的未复权收盘价。停牌或缺行情的持仓日保留空值。",
}


@dataclass
class Exposure:
    intervals: list = field(default_factory=list)
    opened: str | None = None

    def observe(self, quantity, day):
        if quantity and self.opened is None:
            self.opened = day
        elif not quantity and self.opened is not None:
            self.intervals.append((self.opened, day))
            self.opened = None

    def summary(self, as_of):
        periods = [{"start": a, "end": b, "closed": True} for a, b in self.intervals]
        if self.opened is not None:
            periods.append({"start": self.opened, "end": as_of, "closed": False})
        days = sum((date.fromisoformat(p["end"]) - date.fromisoformat(p["start"])).days for p in periods)
        return {"holdingDays": days, "holdingPeriods": periods}


@dataclass
class Strategy:
    holding: Holding = field(default_factory=Holding)
    exposure: Exposure = field(default_factory=Exposure)
    buy_amount: Decimal = ZERO
    sell_amount: Decimal = ZERO

    def apply(self, fill):
        self.holding.apply(fill)
        self.exposure.observe(self.holding.quantity, fill["date"])
        if fill["side"] == "distribution":
            return
        amount = fill["quantity"] * fill["price"]
        if fill["side"] == "buy":
            self.buy_amount += amount
        else:
            self.sell_amount += amount


def _number(value):
    n = Decimal(str(value))
    if not n.is_finite():
        raise ValueError("金额无效")
    return n


def _executions(rows, as_of):
    result = []
    symbols = set()
    ids = set()
    for row in merge_movements(rows, []):
        day = date.fromisoformat(row["date"]).isoformat()
        if day > as_of:
            continue
        data = row["payload"]
        trade_id = row["id"]
        if not trade_id or trade_id in ids or not row["symbol"] or data.get("symbol", row["symbol"]) != row["symbol"]:
            raise ValueError("成交归属或标识无效")
        ids.add(trade_id)
        symbols.add(row["symbol"])
        qty = data["quantity"]
        if data["side"] == "distribution":
            cash = _number(data["cashAmount"])
            if type(qty) is not int or qty < 0 or cash < 0 or not (qty or cash) or data["date"] != day:
                raise ValueError("分红送转的份额或日期无效")
            result.append({**data, "seq": row["seq"], "id": row["id"], "time": time.fromisoformat(row["time"]),
                           "cashAmount": cash})
            continue
        price, fees = _number(data["price"]), _number(data["fees"])
        if (type(qty) is not int or qty <= 0 or price <= 0 or fees < 0 or data["side"] not in ("buy", "sell")
                or data.get("date", day) != day):
            raise ValueError("成交数量、日期、方向或金额无效")
        result.append({"date": day, "time": time.fromisoformat(row["time"]), "seq": row["seq"], "id": trade_id,
                       "strategy": data.get("strategy") or UNASSIGNED_STRATEGY,
                       "quantity": qty, "price": price, "fees": fees, "side": data["side"]})
    if len(symbols) > 1:
        raise ValueError("会话内存在多个标的")
    return result


def _close(closes, day):
    mark = closes.get(day)
    if (not isinstance(mark, Mapping) or not mark.get("source") or mark.get("priceBasis", "unadjusted") != "unadjusted"
            or mark.get("currency", "CNY") != "CNY" or mark.get("date", day) != day
            or mark.get("kind") == "minute" or mark.get("status") == "suspended"):
        return None, None
    try:
        price = _number(mark["price"])
    except (KeyError, ValueError, InvalidOperation):
        return None, None
    return (price, {**mark, "date": day, "price": float(price)}) if price > 0 else (None, None)


def _summary(buy, sell, fees, net, realized, quantity, price, exposure):
    value = _market_value(quantity, price)
    pnl = net + value if value is not None else None
    pct = pnl * 100 / buy if buy and pnl is not None else None
    return {"buyAmount": rounded(buy), "sellAmount": rounded(sell), "fees": rounded(fees),
            "netCashFlow": rounded(net), "realized": rounded(realized), "quantity": quantity,
            "marketValue": rounded(value), "pnl": rounded(pnl), "returnPct": rounded(pct, "0.0001"),
            **exposure}


def _market_value(quantity, price):
    if not quantity:
        return ZERO
    return None if price is None else quantity * price


def cycle_metrics(rows, closes, trading_days, *, as_of, ledger_complete=True, calendar_source=None):
    """Value one symbol/session through as_of (ISO day). Input rows have ledger_query's mapping shape.

    closes maps ISO days to same-day unadjusted CNY marks with price and source (plus evidence IDs).
    trading_days is the verified set of open days covering the period, or None for unknown coverage.
    ledger_complete=False means the caller knows there are missing/unattributable older executions.
    """
    as_of = date.fromisoformat(as_of).isoformat()
    totals = _summary(ZERO, ZERO, ZERO, ZERO, ZERO, 0, None, Exposure().summary(as_of))
    result = {"status": "no_trades", "asOf": as_of, "period": {"start": None, "end": None},
              "tradeIds": [], "totals": totals, "strategies": [], "equityPath": [],
              "drawdown": {"status": "not_applicable", "initialReserve": 0, "maxPct": None,
                           "peakDate": None, "peakBasis": None, "troughDate": None},
              "calendarSource": calendar_source, "methodology": dict(METHOD), "issues": []}
    issues = result["issues"]
    drawdown = result["drawdown"]
    books = {}
    exposure = Exposure()
    # One state per execution day. Track cash deficits after every fill, including intraday lows.
    end_states = {}
    quantity, net, reserve = 0, ZERO, ZERO
    try:
        executions = _executions(rows, as_of)
        result["tradeIds"] = [f["id"] for f in executions if f["side"] != "distribution"]
        receipts = [f for f in executions if f["side"] == "distribution"]
        if receipts:
            result["distributionIds"] = list(dict.fromkeys(f["distributionId"] for f in receipts))
            result["methodology"]["distributions"] = "到账日计入实收红利和送转股。红利计入净现金流和已实现收益，送转股沿用原策略剩余总成本。"
        if not ledger_complete:
            raise ValueError("成交历史不完整")
        for fill in executions:
            day, strategy = fill["date"], fill["strategy"]
            if strategy not in books:
                books[strategy] = Strategy()
            book = books[strategy]
            previous_cash, previous_quantity = book.holding.net_cash, book.holding.quantity
            book.apply(fill)
            net += book.holding.net_cash - previous_cash
            quantity += book.holding.quantity - previous_quantity
            reserve = max(reserve, -net)
            exposure.observe(quantity, day)
            end_states[day] = quantity, net
    except (KeyError, TypeError, ValueError, InvalidOperation, HTTPException):
        issues.append("会话成交历史缺失或无法按实际时序独立核对成本及可售数量。")
        result.update(status="incomplete", totals=dict.fromkeys(totals))
        drawdown.update(status="incomplete", initialReserve=None)
        return result
    if not executions:
        return result

    start = executions[0]["date"]
    end = as_of if quantity else executions[-1]["date"]
    result["period"] = {"start": start, "end": end}
    observed = {d for d in closes if start <= d <= end}
    fills_days = set(end_states)
    if trading_days is None:
        issues.append("缺少覆盖实际持仓期间的交易日历。")
        days = observed | fills_days
        if quantity:
            days.add(end)
    else:
        expected = {d for d in trading_days if start <= d <= end}
        if not (fills_days | observed).issubset(expected):
            issues.append("交易日历与成交日或已提供的行情日不符。")
        days = expected | fills_days | observed

    running_qty, running_net = 0, ZERO
    peak, peak_date, peak_basis = reserve, start, "opening_reserve"
    fall = ZERO
    missing_marks = 0
    last_price = None
    for day in sorted(days):
        running_qty, running_net = end_states.get(day, (running_qty, running_net))
        price, mark = _close(closes, day) if running_qty else (None, None)
        value = _market_value(running_qty, price)
        cash = reserve + running_net
        equity = cash + value if value is not None else None
        result["equityPath"].append({"date": day, "quantity": running_qty, "cash": rounded(cash),
                                     "marketValue": rounded(value), "equity": rounded(equity), "mark": mark})
        last_price = price
        if equity is None:
            missing_marks += 1
        elif equity > peak:
            peak, peak_date, peak_basis = equity, day, "close"
        elif peak and (loss := (peak - equity) / peak) > fall:
            fall = loss
            drawdown.update(peakDate=peak_date, peakBasis=peak_basis, troughDate=day)
    if missing_marks:
        issues.append(f"{missing_marks} 个持仓日缺少可核验的当日人民币未复权收盘价。")
    status = "incomplete" if issues else "complete"
    drawdown.update(status=status, initialReserve=rounded(reserve))
    if issues:
        drawdown.update(peakDate=None, peakBasis=None, troughDate=None)
    else:
        drawdown["maxPct"] = rounded(fall * 100, "0.0001")

    buy, sell, fees, realized = ZERO, ZERO, ZERO, ZERO
    for name, book in sorted(books.items()):
        h = book.holding
        values = _summary(book.buy_amount, book.sell_amount, h.fees, h.net_cash, h.realized,
                          h.quantity, last_price, book.exposure.summary(as_of))
        if receipts:
            values["dividendCash"] = rounded(h.dividend_cash)
        result["strategies"].append({"strategy": name, **values})
        buy += book.buy_amount
        sell += book.sell_amount
        fees += h.fees
        realized += h.realized
    result.update(status=status, totals=_summary(buy, sell, fees, net, realized, quantity,
                                                 last_price, exposure.summary(as_of)))
    if receipts:
        result["totals"]["dividendCash"] = rounded(sum(f["cashAmount"] for f in receipts))
    return result
