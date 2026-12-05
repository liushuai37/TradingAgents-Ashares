"""Background mark-to-market observations for registered stock monitors."""
import asyncio
from datetime import datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation
import logging

from fastapi import HTTPException, Response
from sqlalchemy import insert, select
from sqlalchemy.exc import SQLAlchemyError

from .market_collection import SHANGHAI, _read_monitor
from .portfolio import account_holdings, fills, ledger_query, marks, rounded, strategy_holdings
from .portfolio_sessions import monitor_samples, monitors

logger = logging.getLogger(__name__)


def _market_session(symbol, local, lookback_days=21):
    day = local.date().isoformat()
    start = local.date() - timedelta(days=lookback_days)
    page = _read_monitor("daily-bars", Response(), {"symbols": symbol, "from": start.isoformat(), "to": day,
                         "part": "trade_cal", "projection": "source-tables-v1", "pageSize": "200"})
    exchange = {"SH": "SSE", "SZ": "SZSE", "BJ": "BSE"}[symbol[-2:]]
    rows = [row for row in page["rows"]
            if row.get("exchange") == exchange and row.get("cal_date") == local.strftime("%Y%m%d")]
    flags = {str(row["is_open"]) for row in rows}
    prior = {row.get("pretrade_date") for row in rows}
    previous = None
    if len(prior) == 1 and (value := prior.pop()):
        try:
            parsed = datetime.strptime(value.replace("-", ""), "%Y%m%d").date()
            if parsed < local.date():
                previous = parsed
        except (AttributeError, TypeError, ValueError):
            pass
    if previous is None and lookback_days:
        flags_by_day = {}
        for row in page["rows"]:
            if row.get("exchange") == exchange:
                flags_by_day.setdefault(row.get("cal_date"), set()).add(str(row["is_open"]))
        candidate = local.date() - timedelta(days=1)
        while candidate >= start:
            earlier = flags_by_day.get(candidate.strftime("%Y%m%d"))
            if earlier == {"1"}:
                previous = candidate
                break
            if earlier != {"0"}:
                break  # Missing calendar rows cannot prove consecutive exchange sessions.
            candidate -= timedelta(days=1)
    if flags == {"0"}:
        return "closed", previous
    if flags != {"1"}:
        return "calendar_unknown", None
    clock = local.time()
    if clock < time(9, 31):
        return "pre_open", previous
    if time(11, 30) < clock < time(13, 1):
        return "lunch", previous
    return ("post_close" if clock >= time(15, 0) else "trading"), previous


def _market_phase(symbol, local):
    return _market_session(symbol, local, lookback_days=0)[0]


def _minute_quote(symbol, local):
    day = local.date().isoformat()
    page = _read_monitor("intraday-minutes", Response(), {
        "symbols": symbol, "tradeDate": day, "mode": "snapshot", "pageSize": "1000",
    })
    if page.get("nextCursor"):
        raise ValueError("incomplete minute snapshot")
    quotes = []
    for row in page["rows"]:
        if row.get("symbol") == symbol and row.get("tradeDate") == day and row.get("bar"):
            stamp = datetime.fromisoformat(row["minuteEndAt"].replace("Z", "+00:00"))
            if stamp.tzinfo and stamp <= local:
                end = stamp.astimezone(SHANGHAI)
                if end.date() == local.date() and (time(9, 30) < end.time() <= time(11, 30)
                                                   or time(13) < end.time() <= time(15)):
                    quotes.append((stamp, row))
    if not quotes:
        return None
    stamp, row = max(quotes, key=lambda p: p[0])
    # Count only open-session seconds since the observed minute, including across the lunch break.
    lag = timedelta()
    for opening, closing in ((time(9, 30), time(11, 30)), (time(13), time(15))):
        left = max(stamp, datetime.combine(local.date(), opening, SHANGHAI))
        right = min(local, datetime.combine(local.date(), closing, SHANGHAI))
        lag += max(right - left, timedelta())
    return {"price": row["bar"]["close"], "date": day, "quotedAt": stamp.isoformat(), "kind": "minute",
            "tradingLagSeconds": int(lag.total_seconds()), "dataVersion": page["dataVersion"],
            "source": row["source"], "releaseId": row["releaseId"]}


def _daily_quote(symbol, end, previous=None):
    day = end.isoformat()
    page = _read_monitor("daily-bars", Response(), {
        "symbols": symbol, "from": (end - timedelta(days=45)).isoformat(), "to": day,
        "part": "daily", "projection": "source-tables-v1", "pageSize": "1000",
    })
    quotes = [(datetime.strptime(r["trade_date"], "%Y%m%d").date(), r) for r in page["rows"]
              if r.get("ts_code") == symbol and r.get("close") is not None]
    if page.get("nextCursor"):
        raise ValueError("incomplete daily snapshot")
    if not quotes:
        return None
    quote_day, row = max(quotes, key=lambda p: p[0])
    if quote_day > end:
        raise ValueError("future quote")
    quote = {"price": row["close"], "date": quote_day.isoformat(), "kind": "daily",
             "dataVersion": page["dataVersion"], "source": page["source"]}
    if quote_day == end and previous is not None:
        previous_price = next((r["close"] for d, r in quotes if d == previous), None)
        if previous_price is not None:
            quote.update(previousClose=previous_price, previousCloseDate=previous.isoformat(),
                         previousCloseVersion=page["dataVersion"])
    return quote


def _minute_with_previous(symbol, quote, previous):
    if quote and previous is not None:
        try:
            close = _daily_quote(symbol, previous)
        except (ValueError, HTTPException):
            close = None
        if close and close["date"] == previous.isoformat():
            quote.update(previousClose=close["price"], previousCloseDate=close["date"],
                         previousCloseVersion=close["dataVersion"])
    return quote


def shared_quote(symbol, now):
    local = now.astimezone(SHANGHAI)
    phase, previous = _market_session(symbol, local)
    minute_missing = False
    if phase in ("trading", "lunch"):
        try:
            quote = _minute_quote(symbol, local)
        except HTTPException:
            quote = None
        if quote:
            return {**_minute_with_previous(symbol, quote, previous), "marketPhase": phase}
        minute_missing = True
    # Historical replays before the close must never use the current day's end-of-day quote.
    end = local.date() if local.time() >= time(15) else local.date() - timedelta(days=1)
    quote = _daily_quote(symbol, end, previous if end == local.date() else None)
    if phase == "post_close" and (not quote or quote["date"] != local.date().isoformat()):
        try:
            minute = _minute_quote(symbol, local)
        except HTTPException:
            minute = None
        if minute:
            if previous and quote and quote["date"] == previous.isoformat():
                minute.update(previousClose=quote["price"], previousCloseDate=quote["date"],
                              previousCloseVersion=quote["dataVersion"])
            return {**minute, "marketPhase": "awaiting_daily_close"}
        minute_missing = True
    return {**quote, "marketPhase": phase, "minuteMissing": minute_missing} if quote else None


def evaluate(store, mode, symbol, at=None):
    started = at or datetime.now(timezone.utc)
    day = started.astimezone(SHANGHAI).date().isoformat()
    minute = started.astimezone(timezone.utc).isoformat(timespec="minutes")[:16]
    match = ((monitor_samples.c.mode == mode) & (monitor_samples.c.symbol == symbol) &
             (monitor_samples.c.minute == minute))
    with store.db.connect() as conn:
        if conn.scalar(select(monitor_samples.c.minute).where(match)):
            return
    quote = failure = None
    try:
        if mode == "offline":
            with store.db.connect() as conn:
                quote = marks(conn, mode, day, [symbol]).get(symbol)
            if quote:
                quote = {**quote, "kind": "saved-daily"}
        else:
            quote = shared_quote(symbol, started)
        if quote:
            price = Decimal(str(quote["price"]))
            if not price.is_finite() or price <= 0 or not quote["source"]:
                raise ValueError("invalid quote")
        else:
            failure = "缺少已发布且适用于该股票的未复权报价。"
    except (HTTPException, KeyError, TypeError, ValueError, InvalidOperation):
        failure = "无法读取或核验行情服务的报价。"
        quote = None
    with store._write() as conn:
        enabled = conn.scalar(select(monitors.c.enabled).where(monitors.c.mode == mode, monitors.c.symbol == symbol))
        if not enabled or conn.scalar(select(monitor_samples.c.minute).where(match)):
            return
        rows = conn.execute(ledger_query(mode).where(fills.c.symbol == symbol, fills.c.date <= day)).mappings()
        holding = account_holdings(strategy_holdings(rows)).get(symbol)
        qty, cost = (holding.quantity, holding.cost) if holding else (0, Decimal(0))
        value = qty * price if quote else None
        completed = at or datetime.now(timezone.utc)
        stamp = completed.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
        result = "failed" if failure else "observed"
        if quote and quote.get("marketPhase") == "calendar_unknown":
            result = "calendar_unknown"
        elif quote and quote["kind"] == "minute":
            if quote["tradingLagSeconds"] > 180:
                result = "older_minute"
            elif quote.get("marketPhase") == "awaiting_daily_close":
                result = "awaiting_daily_close"
        elif quote and quote["date"] != day:
            result = "prior_close"
        reason = failure
        if quote and quote.get("minuteMissing"):
            reason = "当前交易日分钟报价不可用，估值沿用所列日期的收盘价。"
        if quote and quote.get("marketPhase") == "calendar_unknown":
            reason = "该交易所日历未发布此日开市状态，仅显示已归档收盘估值。"
        sample = {"result": result, "checkedAt": stamp, "asOf": day, "quote": quote, "reason": reason,
                  "quantity": qty, "cost": rounded(cost), "value": rounded(value),
                  "unrealized": rounded(value - cost) if value is not None else None}
        conn.execute(insert(monitor_samples).values(mode=mode, symbol=symbol, minute=minute, day=day,
                                                    recorded_at=stamp, sample=sample))
        return sample


def _enabled(store):
    with store.db.connect() as conn:
        return list(conn.execute(select(monitors.c.mode, monitors.c.symbol).where(monitors.c.enabled.is_(True))
                                 .order_by(monitors.c.mode, monitors.c.symbol)))


async def run_monitor(store, stop):
    while not stop.is_set():
        try:
            for mode, symbol in await asyncio.to_thread(_enabled, store):
                if stop.is_set():
                    return
                await asyncio.to_thread(evaluate, store, mode, symbol)
        except SQLAlchemyError:
            logger.exception("持仓监控暂时无法读写数据库")
        try:
            await asyncio.wait_for(stop.wait(), timeout=60)
        except TimeoutError:
            pass
