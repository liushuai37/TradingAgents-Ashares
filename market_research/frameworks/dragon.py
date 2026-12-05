"""One disclosure observation per stock and trading day, with amounts kept within each reason."""

import hashlib
import json
import re
from collections import defaultdict
from datetime import date
from decimal import Decimal, InvalidOperation

from .contract import Capabilities

ID = "dragon-tiger"
SAMPLING = "disclosure"
RULE = "dragon-tiger-disclosure/1"
OPERATIONS = ("getSnapshot", "getEvents", "replay")
KINDS = ("dragonListing",)
CAPABILITIES = Capabilities(
    ID,
    "龙虎榜",
    "按已取得的榜单与席位披露核对同股各上榜原因、金额与连续交易日。",
    ID,
    (SAMPLING,),
    OPERATIONS,
    (ID,),
    ("query_framework_state", "query_framework_events"),
)


def canonical(value):
    return json.dumps(
        value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")
    )


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def day(value):
    if isinstance(value, str):
        parsed = date.fromisoformat(value)
        if value in (parsed.isoformat(), parsed.strftime("%Y%m%d")):
            return parsed.isoformat()
    raise ValueError("龙虎榜交易日期无效。")


def definition(symbol):
    if not isinstance(symbol, str) or not re.fullmatch(r"[0-9]{6}\.(SH|SZ|BJ)", symbol):
        raise ValueError("龙虎榜仅支持有效的 A 股证券代码。")
    return {
        "frameworkId": ID,
        "symbol": symbol,
        "samplingPeriod": SAMPLING,
        "ruleVersion": RULE,
        "parameters": {"scope": "published-trading-days"},
        "operations": list(OPERATIONS),
    }


def normalize(raw):
    symbol = definition(raw["symbol"])["symbol"]
    source = raw.get("source")
    if not isinstance(source, str) or not source.strip():
        raise ValueError("龙虎榜缺少实际来源。")
    as_of = day(raw["asOf"])
    if not isinstance(raw["tradingDays"], list):
        raise ValueError("缺少龙虎榜交易日历。")
    days = [day(d) for d in raw["tradingDays"]]
    if not days or days != sorted(set(days)) or days[-1] > as_of:
        raise ValueError("交易日历须唯一、升序且在研究截止日内。")
    sessions = set(days)
    packet = {"symbol": symbol, "source": source, "asOf": as_of, "tradingDays": days}
    for key in ("disclosures", "seats"):
        rows = raw.get(key)
        if not isinstance(rows, list):
            raise ValueError("龙虎榜完整回执缺少榜单或席位行。")
        for row in rows:
            if (
                not isinstance(row, dict)
                or row.get("ts_code") != symbol
                or day(row["trade_date"]) not in sessions
            ):
                raise ValueError("龙虎榜记录超出原查询的股票或交易日历。")
        # Preserve supplier row order for independent verification of each archived table digest.
        packet[key] = list(rows)
    if not isinstance(raw.get("missingSeatDays"), list):
        raise ValueError("龙虎榜回执缺少席位覆盖。")
    unavailable = set(map(day, raw["missingSeatDays"]))
    listed = {day(r["trade_date"]) for r in packet["disclosures"]}
    seats = {day(r["trade_date"]) for r in packet["seats"]}
    if not unavailable <= listed or not seats <= listed or unavailable & seats:
        raise ValueError("榜单、席位行及无权限日期记录相互冲突。")
    packet["missingSeatDays"] = sorted(unavailable)
    return packet


def _amount(value):
    try:
        number = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    return number if number.is_finite() else None


def _common(rows, name):
    values = {_amount(r.get(name)) for r in rows}
    if len(values) == 1:
        value = values.pop()
        if value is not None:
            text = format(value, "f")
            return text.rstrip("0").rstrip(".") if "." in text else text
    return None


def _concentration(seats, side, column):
    if any(str(r.get("side")) not in ("0", "1") for r in seats):
        return None, None
    side_rows = [r for r in seats if str(r.get("side")) == side]
    if len({_seat_key(r) for r in side_rows}) != len(side_rows):
        # Identical published rows can be a duplicate or two unnamed seats. The true denominator is unknown.
        return None, None
    amounts = [_amount(r.get(column)) for r in side_rows]
    if not amounts or any(v is None or v < 0 for v in amounts) or sum(amounts) <= 0:
        return None, None
    peak = max(amounts)
    leaders = [r.get("exalter") for r, v in zip(side_rows, amounts, strict=True) if v == peak]
    return (
        leaders[0] if len(leaders) == 1 and leaders[0] else None,
        float(100 * peak / sum(amounts)),
    )


def _seat_key(row):
    return (
        str(row.get("exalter") or "").strip(),
        str(row.get("side")),
        _amount(row.get("buy")),
        _amount(row.get("sell")),
        _amount(row.get("net_buy")),
    )


def rows_for(packet):
    lists = defaultdict(lambda: defaultdict(list))
    seats = defaultdict(list)
    for r in packet["disclosures"]:
        lists[day(r["trade_date"])][str(r.get("reason") or "").strip()].append(r)
    for r in packet["seats"]:
        seats[(day(r["trade_date"]), str(r.get("reason") or "").strip())].append(r)
    row_days = {d for d, _ in seats}
    unavailable = set(packet["missingSeatDays"])
    result, streak, left_open = [], 0, True
    for d in packet["tradingDays"]:
        reasons = []
        for reason, entries in sorted(lists[d].items()):
            group = sorted(seats.get((d, reason), []), key=canonical) if reason else []
            buy_leader, buy_pct = _concentration(group, "0", "buy")
            sell_leader, sell_pct = _concentration(group, "1", "sell")
            reasons.append(
                {
                    "reason": reason or "原因未披露",
                    "buy": _common(entries, "l_buy"),
                    "sell": _common(entries, "l_sell"),
                    "net": _common(entries, "net_amount"),
                    "buyLeader": buy_leader,
                    "seatBuyPct": buy_pct,
                    "sellLeader": sell_leader,
                    "seatSellPct": sell_pct,
                    "seats": group,
                }
            )
        coverage = "not_applicable"
        if reasons:
            streak += 1
            coverage = (
                "unavailable" if d in unavailable else "available" if d in row_days else "empty"
            )
        else:
            streak, left_open = 0, False
        result.append(
            {
                "date": d,
                "listed": bool(reasons),
                "streakAtLeast": streak,
                "streak": None if left_open else streak,
                "seatCoverage": coverage,
                "reasons": reasons,
            }
        )
    return result


def listed_fact(row):
    if not row["listed"]:
        return None
    reasons = [{k: v for k, v in r.items() if k != "seats"} for r in row["reasons"]]
    net = [_amount(r["net"]) for r in reasons]
    direction = "neutral"
    if all(v is not None and v > 0 for v in net):
        direction = "bullish"
    elif all(v is not None and v < 0 for v in net):
        direction = "bearish"
    return {
        "id": "list-" + row["date"],
        "date": row["date"],
        "kind": KINDS[0],
        "direction": direction,
        "reasons": reasons,
        "seatCoverage": row["seatCoverage"],
    }


class DragonTiger:
    """The application binds SQL reads to its own research store for this framework."""

    def get_capabilities(self):
        return CAPABILITIES

    def states(self, conn, symbol=None, **kwargs):
        from server.dragon_disclosures import states

        return states(conn, symbol, **kwargs)

    def get_snapshot(self, conn, state_id, as_of=None, **kwargs):
        from server.dragon_disclosures import get_snapshot

        return get_snapshot(conn, state_id, as_of, **kwargs)

    replay = get_snapshot

    def get_events(self, conn, state_id, as_of=None, **kwargs):
        from server.dragon_disclosures import get_events

        return get_events(conn, state_id, as_of, **kwargs)
