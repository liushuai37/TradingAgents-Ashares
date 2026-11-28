"""Annual industry re-entry statistics and point-in-time next-session observations."""

from datetime import date, timedelta
from math import ceil, isfinite
from statistics import mean, median


MIN_SAMPLES = 5


def _leaders(pct, codes, top_n):
    """An incomplete cross-section cannot establish either entry or exit."""
    if not isinstance(pct, (list, tuple)) or len(pct) != len(codes):
        return None
    if any(type(value) not in (float, int) or not isfinite(value) for value in pct):
        return None
    order = sorted(range(len(codes)), key=lambda index: (-pct[index], codes[index]))
    return {codes[index] for index in order[:top_n]}


def _industry_watch(sector, dates, leaders):
    code = sector["code"]
    periods, on_sessions, off_sessions = [], [], []
    entry = exit_day = previous = None
    for index, top in enumerate(leaders):
        if top is None:
            # Even if the next observed state is the same, a spell may have ended.
            entry = exit_day = previous = None
            continue
        ranked = code in top
        if ranked and previous is False:
            if entry is not None and exit_day is not None:
                periods.append(index - entry)
                on_sessions.append(exit_day - entry)
                off_sessions.append(index - exit_day)
            entry = index
            exit_day = None
        elif not ranked and previous is True and entry is not None:
            exit_day = index
        previous = ranked

    samples = len(periods)
    mean_cycle = mean(periods) if samples else None
    threshold = ceil(mean_cycle) if samples >= MIN_SAMPLES else None
    elapsed = outside = remaining = None
    if previous is True:
        status = "in_rank"
    elif previous is None or entry is None or exit_day is None:
        status = "unavailable"
    else:
        # The next trading session has index len(dates) regardless of calendar gaps.
        elapsed = len(dates) - entry
        outside = len(dates) - exit_day
        if threshold is None:
            status = "insufficient"
        else:
            remaining = threshold - elapsed
            if remaining == 0:
                status = "due"
            elif remaining < 0:
                status = "overdue"
            else:
                status = "upcoming"

    return {
        "code": code,
        "name": sector["name"],
        "status": status,
        "samples": samples,
        "meanCycle": mean_cycle,
        "medianCycle": median(periods) if samples else None,
        "meanOn": mean(on_sessions) if samples else None,
        "meanOff": mean(off_sessions) if samples else None,
        "lastEntry": dates[entry] if entry is not None else None,
        "lastExit": dates[exit_day] if exit_day is not None else None,
        "elapsedNext": elapsed,
        "offSessions": outside,
        "threshold": threshold,
        "remainingSessions": remaining,
    }


def build_rotation_watch(
    sectors, days, *, as_of, next_session, top_n=5, expected_sessions=None
):
    """Rank aligned pct columns and project the next trading session at the as-of close.

    Pass the exchange's open dates as expected_sessions if quote days can be absent.
    Without a separate calendar, days must already include a row per open session.
    """
    end = date.fromisoformat(as_of)
    if date.fromisoformat(next_session) <= end:
        raise ValueError("下一交易日必须晚于观察日")
    start = (end - timedelta(days=364)).isoformat()
    codes = [sector["code"] for sector in sectors]
    if len(set(codes)) != len(codes) or not 1 <= top_n <= len(codes):
        raise ValueError("行业目录重复或不足以确定排名")

    quotes = {}
    for day in days:
        trading_date = day["date"]
        if start <= trading_date <= as_of:
            if trading_date in quotes:
                raise ValueError("交易日行情重复")
            quotes[trading_date] = day.get("pct")
    calendar = quotes if expected_sessions is None else expected_sessions
    dates = sorted({as_of} | {day for day in calendar if start <= day <= as_of})
    leaders = [_leaders(quotes.get(day), codes, top_n) for day in dates]
    return {
        "asOf": as_of,
        "nextSession": next_session,
        "windowStart": start,
        "topN": top_n,
        "minSamples": MIN_SAMPLES,
        "totalSessions": len(dates),
        "completeSessions": sum(top is not None for top in leaders),
        "industries": [
            _industry_watch(sector, dates, leaders)
            for sector in sorted(sectors, key=lambda item: item["code"])
        ],
    }
