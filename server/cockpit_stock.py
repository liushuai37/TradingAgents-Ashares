"""Read one stock using the cockpit's observation clock and shared market watermark."""
from datetime import date, datetime, time, timezone
from decimal import Decimal
import sqlite3
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request, Response
from pydantic import AwareDatetime

from .cockpit_archive import read_captured, stamp
from .cockpit_market import market_view
from .cockpit_portfolio import Stock, _frameworks
from .framework_signals import observation_at
from .market_collection import SHANGHAI, _read_monitor
from .portfolio import Mode

router = APIRouter(prefix="/api/market-monitor/stocks")
Snapshot = Annotated[str | None, Query(pattern=r"^[0-9a-f]{64}$")]


def decimal_text(value):
    if value is None:
        return None
    number = Decimal(str(value))
    if not number.is_finite():
        raise ValueError("invalid market number")
    return format(number, "f")


def daily_rows(symbol, start, day, through, version):
    page = _read_monitor("daily-bars", Response(), {"symbols": symbol, "from": start.isoformat(), "to": day.isoformat(),
                         "projection": "observed-bars-v1", "dataVersion": version, "pageSize": "30"})
    units = page["units"]
    request = page["request"]
    if (page["dataVersion"] != version or page["nextCursor"] or datetime.fromisoformat(page["availableAt"]) > through
            or (request["symbols"], request["from"], request["to"], request["projection"]) !=
               ([symbol], start.isoformat(), day.isoformat(), "observed-bars-v1") or
            (units["prices"], units["amountCny"], units["volumeLots"]) != ("CNY", "CNY", "lot")):
        raise ValueError("daily page does not match requested version or units")
    rows = []
    previous = None
    for row in page["rows"]:
        observed = date.fromisoformat(row["tradeDate"])
        if row["symbol"] != symbol or not start <= observed <= day or (previous and previous >= observed):
            raise ValueError("daily date or stock mismatch")
        previous = observed
        bar = row["bar"]
        if bar is None or datetime.combine(observed, time(15), SHANGHAI) > through:
            continue
        arrival = datetime.fromisoformat(row["barAvailableAt"])
        if arrival.tzinfo is None or arrival > through or not row["barSource"]:
            raise ValueError("daily bar crossed knowledge boundary")
        prices = {k: decimal_text(bar[k]) for k in ("open", "high", "low", "close")}
        if None in prices.values():
            raise ValueError("incomplete daily OHLC")
        rows.append({"date": observed.isoformat(), **prices, "volumeHands": decimal_text(bar["volumeLots"]),
                     "amountYuan": decimal_text(bar["amountCny"]), "source": row["barSource"],
                     "availableAt": stamp(arrival)})
    return rows


def framework_views(store, symbol, day, known, definitions, market_version):
    result = []
    for instance in sorted(definitions, key=lambda item: item["instanceId"]):
        item = {key: instance[key] for key in ("instanceId", "frameworkId", "samplingPeriod")}
        try:
            if instance["symbol"] != symbol:
                raise ValueError("instance stock mismatch")
            view = observation_at(store, instance, day, known)
            # The archive adapter has checked its publication cutoff. Pin identity here too.
            clocks = [datetime.fromisoformat(view[k]) for k in ("availableAt", "consumedAt", "projectedAt")
                      if view.get(k)]
            available = max(clocks) if clocks else None
            if (view["symbol"] != symbol or view["frameworkId"] != instance["frameworkId"] or
                    date.fromisoformat(view["asOf"]) > day or not view["stateId"] or not view["dataVersion"] or
                    not available or available > known):
                raise ValueError("framework scope mismatch")
            if instance["samplingPeriod"] == "1m":
                # Minute structure consumes that same shared publication stream. A newer generation
                # from a reset database cannot stand in for the cockpit's earlier epoch.
                market_epoch, _, market_water = (market_version or "").rpartition(":")
                epoch, _, water = view["dataVersion"].rpartition(":")
                if not epoch or epoch != market_epoch or int(water) > int(market_water):
                    raise ValueError("minute state crossed market watermark")
            header = {k: view[k] for k in ("asOf", "stateId", "dataVersion", "ruleVersion", "summary",
                      "generation", "lastMinuteEndAt", "coverage", "source") if k in view}
            item.update(status="observed", reason=None, observation={**header, "availableAt": stamp(available)})
        except (HTTPException, KeyError, ValueError, TypeError, OSError, sqlite3.Error):
            item.update(status="unavailable", reason="所选时点没有可核实的框架归档。", observation=None)
        result.append(item)
    return result


def stock_observation(store, symbol, mode, day, known, snapshot_id=None):
    if (known.tzinfo is None or known > datetime.now(timezone.utc) or day > known.astimezone(SHANGHAI).date()):
        raise HTTPException(422, "观察日和知识截止时点不匹配。")
    start = date.fromordinal(max(1, day.toordinal() - 29))
    daily = {"from": start.isoformat(), "status": "unpublished", "reason": "所选时点没有可见的日线。", "rows": []}
    definitions = None
    version = None
    frozen = read_captured(store, snapshot_id) if snapshot_id else None
    if frozen:
        if (frozen["asOf"] != day.isoformat() or frozen["mode"] != mode or
                datetime.fromisoformat(frozen["knownAt"]) != known):
            raise HTTPException(409, "股票视图的模式、观察日和知识时点须与冻结驾驶舱一致。")
        for group in ("holdings", "watchlist"):
            card = next((r for r in frozen["portfolio"].get(group, []) if r["symbol"] == symbol), None)
            if card is not None:
                definitions = card.get("frameworks", [])
                break
    try:
        market = frozen["market"] if frozen else market_view(day, known)
        if (market["tradeDate"] != day.isoformat() or datetime.fromisoformat(market["knownAt"]) != known
                or (market["dataVersion"] and datetime.fromisoformat(market["availableAt"]) > known)):
            raise ValueError("market watermark mismatch")
        version = market["dataVersion"]
        if version:
            rows = daily_rows(symbol, start, day, known, version)
            if rows:
                daily.update(status="observed", reason=None, rows=rows)
        else:
            daily["reason"] = "冻结快照未记录可见行情水位。" if frozen else "知识时点尚无已发布的共享行情版本。"
    except (HTTPException, KeyError, ValueError, ArithmeticError, TypeError):
        daily.update(status="unavailable", reason="无法按驾驶舱时点和行情版本核实日线。")
    if definitions is None:
        with store.db.connect() as conn:
            definitions = _frameworks(conn, [symbol], stamp(known))[symbol]
    return {"symbol": symbol, "mode": mode, "asOf": day.isoformat(), "knownAt": stamp(known),
            "snapshotId": snapshot_id, "dataVersion": version, "daily": daily,
            "frameworks": framework_views(store, symbol, day, known, definitions, version)}


@router.get("/{symbol}/observation")
def observation(symbol: Stock, mode: Mode, asOf: date, knownAt: AwareDatetime, request: Request,
                response: Response, snapshotId: Snapshot = None):
    response.headers["Cache-Control"] = "no-store"
    return stock_observation(request.app.state.store, symbol, mode, asOf, knownAt, snapshotId)
