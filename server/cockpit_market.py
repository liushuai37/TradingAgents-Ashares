"""Point-in-time A-share overview from the shared, versioned market service."""
from collections import defaultdict
from datetime import date, datetime, time, timezone
from decimal import Decimal

from fastapi import APIRouter, HTTPException, Query, Response

from .market_collection import SHANGHAI, _read_monitor

router = APIRouter(prefix="/api/market-monitor/cockpit")
INDICES = {"000001.SH": "上证指数", "399001.SZ": "深证成指", "399006.SZ": "创业板指",
           "000300.SH": "沪深300", "000688.SH": "科创50", "899050.BJ": "北证50"}
VENUES = ("SH", "SZ", "BJ")


def total(rows, key):
    values = [r.get(key) for r in rows]
    if not values or None in values:
        return None
    if key in ("amount", "volume"):
        return sum(Decimal(str(v)) for v in values)
    return sum(values)


def slot(hm):
    """One-based closed A-share minute, with lunch removed from the sequence."""
    parsed = time.fromisoformat(hm)
    minute = parsed.hour * 60 + parsed.minute
    if parsed.strftime("%H:%M") == hm:
        if 571 <= minute <= 690:
            return minute - 570
        if 781 <= minute <= 900:
            return minute - 660
    raise ValueError("invalid trading minute")


def cumulative(real, prior):
    """Sum observed interval turnover; only compare a prior point at the exact Shanghai minute."""
    def series(rows):
        totals = {"amount": 0, "volume": 0}
        output = {}
        groups = defaultdict(list)
        for row in rows:
            groups[row["hm"]].append(row)
        venues_seen = set()
        slots_seen = 0
        for hm, group in sorted(groups.items()):
            venues = {row["venue"] for row in group}
            if len(venues) != len(group):
                raise ValueError("duplicate venue and minute")
            venues_seen.update(venues)
            slots_seen += len(group)
            for field in totals:
                part = total(group, field)
                totals[field] = totals[field] + part if totals[field] is not None and part is not None else None
            output[hm] = {**totals, "observed": sum(row["observed"] for row in group),
                          "missingVenueSlots": slot(hm) * len(venues_seen) - slots_seen, "venues": frozenset(venues_seen)}
        return output
    today, previous = series(real), series(prior)
    points = []
    for hm, r in today.items():
        other = previous.get(hm)
        comparable = (other and not r["missingVenueSlots"] and not other["missingVenueSlots"]
                      and r["venues"] == other["venues"])
        points.append({"time": hm, "amountYuan": r["amount"], "volumeHands": r["volume"], "observed": r["observed"],
                       "missingVenueSlots": r["missingVenueSlots"],
                       "previousObserved": other["observed"] if comparable else None,
                       "previousAmountYuan": other["amount"] if comparable else None,
                       "previousVolumeHands": other["volume"] if comparable else None})
    return points


def index_views(data):
    daily = {(r["index_code"], r["today"]): r["close_px"] for r in data["indices"]}
    changes = {r["index_code"]: r.get("source_pct_change") for r in data["indices"] if r["today"]}
    minutes = defaultdict(list)
    for row in data["indexMinutes"]:
        minutes[row["symbol"]].append({"time": row["hm"], "close": row["close_px"]})
    result = []
    for symbol, name in INDICES.items():
        points = sorted(minutes[symbol], key=lambda r: r["time"])
        prior = daily.get((symbol, False))
        close = daily.get((symbol, True))
        hm = "15:00"
        if close is None and points:
            hm, close = points[-1]["time"], points[-1]["close"]
        result.append({"symbol": symbol, "name": name, "close": close,
                       "changePct": (close / prior - 1) * 100 if close is not None and prior else
                                    changes.get(symbol) if daily.get((symbol, True)) is not None else None,
                       "asOf": f"{data['tradeDate']}T{hm}:00+08:00" if close is not None else None,
                       "points": points, "status": "published" if close is not None else "unpublished",
                       "minuteStatus": "published" if points else "unpublished"})
    return result


def _close_coverage(expected, rows, receipts):
    """Require the date-wide source and an accounted-for population in every selected venue."""
    if not receipts:
        return "partial" if any(r["quoted"] or r["suspended"] for r in rows) else "unverified"
    scope = {r["venue"]: r for r in receipts}
    if set(scope) != expected or any(r["catalog_verified"] is not True or r["unmatched"] != 0 for r in receipts):
        return "unverified"
    if {r["venue"] for r in rows} != expected:
        return "partial"
    for r in rows:
        receipt = scope[r["venue"]]
        if (not r["listed"] or r["listed"] != receipt["listed"] or r["quoted"] != receipt["included"]
                or r["quoted"] + r["suspended"] != r["listed"] or r.get("suspension_conflicts", 0)
                or (r["quoted"] and (r.get("amount") is None or r.get("volume") is None))):
            return "partial"
    return "complete"


def venue_view(data, venue, basis):
    def select(key, today=None):
        return [r for r in data[key] if (venue == "ALL" or r["venue"] == venue)
                and (today is None or r["today"] == today)]
    calendar = select("calendar")
    calendar_flags = {r["is_open"] for r in calendar}
    prior_days = {r["prior"] for r in calendar}
    prior_day = prior_days.pop() if len(prior_days) == 1 else None
    prior_sources = {r.get("prior_source") for r in calendar} if prior_day else set()
    prior_source = next(iter(prior_sources)) if len(prior_sources) == 1 else "mixed" if prior_sources and None not in prior_sources else None
    present = select("daily", True)
    daily = [r for r in present if r["quoted"]]
    previous_rows = select("daily", False)
    previous = [r for r in previous_rows if r["quoted"]]
    latest = select("latest")
    if venue != "ALL":
        basis = "daily" if daily or any(r["suspended"] for r in present) else "minute" if latest else "unpublished"
    points = cumulative(select("minutes", True), select("minutes", False) if prior_day else [])
    current = daily if basis == "daily" else latest
    last = points[-1] if points else {}
    group = [r for r in current if r["quoted"]]
    listed = total(present, "listed")
    quoted = sum(r["quoted"] for r in group)
    suspended = total(present, "suspended") if basis == "daily" else None
    classified = sum(r["classified"] for r in group)
    result = {"venue": venue, "basis": basis, "listed": listed, "quoted": quoted, "suspended": suspended,
              "missing": listed - quoted - suspended if listed is not None and suspended is not None else None,
              "coveragePct": 100 * (quoted + (suspended or 0)) / listed if listed and calendar_flags != {False} else None,
              "calendarStatus": {True: "open", False: "closed"}.get(next(iter(calendar_flags)), "unknown")
                  if len(calendar_flags) == 1 else "unknown",
              "previousDate": prior_day, "previousDateSource": prior_source,
              "points": points, "unknownDirection": quoted - classified}
    for field in ("up", "flat", "down"):
        result[field] = sum(r[field] for r in group) if classified else None
    for side, limit, count in (("upLimit", "uplim", "hicount"), ("downLimit", "downlim", "locount")):
        result[side] = total(group, limit) if quoted and total(group, count) == quoted else None
    expected = set(VENUES) if venue == "ALL" else {venue}
    receipts = [r for r in data.get("closeReceipts", []) if r["venue"] in expected]
    today_receipts = [r for r in receipts if r["today"]]
    result.update(closeCoverage=_close_coverage(expected, present, today_receipts),
                  closeAvailableAt=max((r["available_at"] for r in today_receipts), default=None),
                  previousComparable=None, comparisonReason=None)
    if basis == "daily":
        prior_status = _close_coverage(expected, previous_rows, [r for r in receipts if not r["today"]])
        comparable = (calendar_flags == {True} and bool(prior_day) and result["closeCoverage"] == "complete"
                      and prior_status == "complete")
        result["previousComparable"] = comparable
        if not comparable:
            result["comparisonReason"] = ("缺少适用于所选市场的上一交易日历。" if not prior_day or calendar_flags != {True}
                                          else "本日和上一交易日尚未同时核实完整的收盘量能。")
        same_venues = prior_day and group and {r["venue"] for r in previous} == {r["venue"] for r in group}
        result.update(amountYuan=total(group, "amount"), volumeHands=total(group, "volume"),
                      previousQuoted=total(previous, "quoted") if same_venues else None,
                      previousAmountYuan=total(previous, "amount") if same_venues else None,
                      previousVolumeHands=total(previous, "volume") if same_venues else None)
        if result["closeCoverage"] == "complete" and not group:
            result.update(amountYuan=0, volumeHands=0)
        if comparable:
            result.update(previousQuoted=sum(r["quoted"] for r in previous),
                          previousAmountYuan=total(previous, "amount") if previous else 0,
                          previousVolumeHands=total(previous, "volume") if previous else 0)
    else:
        for field in ("amountYuan", "volumeHands", "previousAmountYuan", "previousVolumeHands"):
            result[field] = last.get(field)
    return result


def market_view(trade_date: date, known_at: datetime):
    if known_at.tzinfo is None or known_at.utcoffset() is None or known_at > datetime.now(timezone.utc):
        raise HTTPException(422, "知识截止时点需含时区，且不能晚于现在。")
    if trade_date > known_at.astimezone(SHANGHAI).date():
        raise HTTPException(422, "交易日不能晚于知识截止日。")
    data = _read_monitor("cockpit-market", Response(), {"tradeDate": trade_date.isoformat(), "knownAt": known_at.isoformat()})
    try:
        if (data["tradeDate"] != trade_date.isoformat() or datetime.fromisoformat(data["knownAt"]) != known_at
                or data["availableAt"] and datetime.fromisoformat(data["availableAt"]) > known_at):
            raise ValueError("crossed market observation")
        local = known_at.astimezone(SHANGHAI)
        cutoff = local.strftime("%H:%M") if trade_date == local.date() else "15:00"
        for row in (*data["minutes"], *data["indexMinutes"]):
            slot(row["hm"])
            if row["hm"] > cutoff:
                raise ValueError("minute later than cutoff")
        if cutoff < "15:00" and (any(r["today"] and (r["quoted"] or r["suspended"]) for r in data["daily"])
                                  or any(r["today"] for r in data["indices"])):
            raise ValueError("daily close later than cutoff")
        calendars = {r["venue"]: r for r in data["calendar"]}
        receipts = data.get("closeReceipts", [])
        for row in receipts:
            receipt_time = datetime.fromisoformat(row["available_at"])
            if (row["venue"] not in VENUES or receipt_time > known_at or receipt_time.tzinfo is None
                    or row["trade_date"] != (data["tradeDate"] if row["today"] else calendars[row["venue"]]["prior"])
                    or row["today"] and cutoff < "15:00"):
                raise ValueError("crossed closing receipt scope or visibility")
        if len(receipts) != len({(r["venue"], r["today"]) for r in receipts}):
            raise ValueError("duplicate closing receipt")
        basis = ("daily" if any(r["today"] and (r["quoted"] or r["suspended"]) for r in data["daily"]) else
                 "minute" if data["latest"] else "unpublished")
        return {"tradeDate": data["tradeDate"], "knownAt": data["knownAt"], "dataVersion": data["dataVersion"],
                "availableAt": data["availableAt"], "source": "共享行情服务", "basis": basis,
                "indices": index_views(data), "venues": [venue_view(data, v, basis) for v in ("ALL", *VENUES)],
                "closeReceipts": receipts,
                "notes": ["统计范围为共享库的沪深北在市 A 股及有行情的个股。覆盖率按本地在市目录计算；观察样本缺少上市登记时分母未知。",
                          "成交量为手，成交额为人民币元。日线采用常规交易时段的 vol 和 amount，不含盘后固定价格交易。部分覆盖时量额仅汇总已报价样本。",
                          "盘中累计仅加总已发布分钟；可比较的两天须在相同市场从开盘起都有连续时段数据。覆盖股票可以不同。",
                          "涨跌家数按有昨收参考价的已报价股票统计，停牌单列。涨跌停家数要求全部已报价股票均有对应限制价。"]}
    except (ValueError, KeyError, TypeError) as exc:
        raise HTTPException(503, "共享行情服务返回了无法核对的市场快照。") from exc


@router.get("/market")
def market(tradeDate: date | None = Query(None), knownAt: datetime | None = Query(None)):
    now = datetime.now(SHANGHAI)
    day = tradeDate or (knownAt or now).astimezone(SHANGHAI).date()
    return market_view(day, knownAt or min(now, datetime.combine(day, time.max, SHANGHAI)))
