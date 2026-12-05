"""Read point-in-time daily marks and exchange calendars from local research evidence."""
import logging
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
from math import isfinite

from sqlalchemy import select

from market_research import data
from market_research.frameworks.archives import archived_runs
from .portfolio import mark_candidates
from .portfolio_cash import known_by
from .store import tasks


log = logging.getLogger(__name__)
DAILY = {"1d", "d", "day", "daily", "日线"}


def _day(value):
    if isinstance(value, str) and len(value) == 10:
        try:
            if date.fromisoformat(value).isoformat() == value:
                return value
        except ValueError:
            pass
    return None


def _is_daily(series):
    # The original frozenPriceSeries omitted interval after validating BARS.interval == "daily".
    if str(series.get("kind", "")).lower() in {"minute", "intraday", "weekly", "monthly"}:
        return False
    return all(str(series[k]).lower() in DAILY for k in
               ("interval", "resolution", "samplingPeriod", "sampling_period", "frequency", "period") if k in series)


def _research_marks(conn, session, start, end, known_at):
    symbol, mode = session["symbol"], session["mode"]
    eligible = set(conn.scalars(select(tasks.c.id).where(tasks.c.input["symbol"].as_string() == symbol,
                            tasks.c.input["mode"].as_string() == mode, tasks.c.input["date"].as_string() <= end)))
    result = {}
    for task, series, cutoff in mark_candidates(conn, mode, end, [symbol], known_at):
        if (task not in eligible or not _is_daily(series) or not isinstance(series.get("source"), str)
                or not series["source"].strip() or not series.get("evidence") or not isinstance(series.get("bars"), list)):
            continue
        captured = series.get("capturedAt")
        if captured is not None and (not isinstance(captured, str) or not known_by(captured, known_at)):
            continue
        through = series.get("asOf") or cutoff
        if not _day(through):
            continue
        cap = min(end, cutoff, through, data.cutoff(known_at).isoformat())
        seen, ambiguous = {}, set()
        for bar in series["bars"]:
            if not isinstance(bar, dict):
                continue
            day = _day(bar.get("date"))
            if not day or not start <= day <= cap or not _is_daily(bar):
                continue
            if day in seen:
                ambiguous.add(day)
            seen[day] = bar
        for day, bar in seen.items():
            if day in result or day in ambiguous:
                continue
            try:
                price = Decimal(str(bar.get("close")))
            except InvalidOperation:
                continue
            if price.is_finite() and price > 0 and isfinite(float(price)) and bar.get("status") != "suspended":
                result[day] = {"price": float(price), "date": day, "symbol": symbol, "currency": "CNY",
                               "priceBasis": "unadjusted", "source": series["source"], "kind": "research_daily",
                               "taskId": task, "evidence": series["evidence"]}
    return result


def _archives(symbol, start, end, known_at):
    candidates = []
    for archive in archived_runs(symbol):
        try:
            manifest = archive.manifest["data"]
            if manifest["requested_start"] > end or manifest["requested_end"] < start:
                continue
            if not known_by(manifest.get("snapshot_created_at"), known_at):
                continue
            directory = archive.path.parent
            path = (directory / "snapshot.json").resolve()
            if not path.is_relative_to(directory.resolve()) or not path.is_file():
                continue
            frozen = data.load_snapshot(path)
            meta = frozen.metadata
            if (meta["symbol"] != symbol or meta["data_version"] != archive.entry["snapshotId"]
                    or meta["data_version"] != manifest["data_version"] or meta["currency"] != "CNY"
                    or meta["source"] != manifest["source"]
                    or meta["snapshot_created_at"] != manifest["snapshot_created_at"]
                    or not known_by(meta["snapshot_created_at"], known_at)):
                continue
            # This manifest has no mode column. A named production Tushare provider or a
            # committed market-service export distinguishes it from offline CSV/sample experiments.
            if meta["source"].lower() not in {"tushare", "tushare-pro", "tushare-compatible"} and not (
                    meta.get("market_data_version") and meta["market_data_version"] == manifest.get("market_data_version")):
                continue
            candidates.append((datetime.fromisoformat(meta["snapshot_created_at"]),
                               archive.entry["runId"], frozen))
        except (KeyError, TypeError, ValueError, OSError, InvalidOperation) as exc:
            log.warning("无法核验交易复盘行情归档 %s (%s)", archive.path.name, type(exc).__name__)
    return sorted(candidates, key=lambda item: (item[0], item[1]), reverse=True)


def collect_cycle_prices(conn, session, start, as_of, known_at):
    """Return (daily marks, verified open days or None, calendar provenance or None).

    Prefer one eligible archive covering the entire period. Within this group, select the
    latest visible revision, then run ID for a stable tie. With only partial archives, the latest
    visible one owns each overlapping day, including its gaps and suspensions. Outside those
    periods use the first eligible research evidence in mark_candidates order.
    """
    if known_at.tzinfo is None or known_at.utcoffset() is None:
        raise ValueError("行情知识时间需要带时区。")
    if not _day(start) or not _day(as_of) or start > as_of:
        raise ValueError("复盘行情区间无效。")
    closes = _research_marks(conn, session, start, as_of, known_at)
    if session["mode"] != "tushare":
        return closes, None, None
    archives = _archives(session["symbol"], start, as_of, known_at)
    covered = [a for a in archives if a[2].metadata["requested_start"] <= start
               and a[2].metadata["requested_end"] >= as_of]
    last_known = data.cutoff(known_at).isoformat()
    days, calendar = None, None
    # Oldest first to let a newer revision replace its whole window, including removed quotes.
    for _, run_id, snapshot in reversed(covered[:1] or archives):
        meta = snapshot.metadata
        begin, end = max(start, meta["requested_start"]), min(as_of, last_known, meta["requested_end"])
        closes = {day: mark for day, mark in closes.items() if not begin <= day <= end}
        provenance = {"source": meta["source"], "runId": run_id, "snapshotId": meta["data_version"],
                      "retrievedAt": meta["snapshot_created_at"], "symbol": meta["symbol"]}
        open_days = set()
        for bar in snapshot.bars:
            if begin <= bar.date <= end:
                open_days.add(bar.date)
                closes[bar.date] = {**provenance, "kind": "experiment_daily", "date": bar.date,
                                    "price": float(bar.raw_close), "priceBasis": "unadjusted", "currency": "CNY"}
        if covered and as_of <= last_known:
            open_days.update(d for d in (*meta["missing_sessions"], *meta["suspended_sessions"]) if begin <= d <= end)
            days = sorted(open_days)
            calendar = {**provenance, "table": "trade_cal", "from": begin, "to": end}
    return closes, days, calendar
