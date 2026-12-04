"""Read saved Tushare cross-sections and retain the first pre-market report for each session."""
from dataclasses import dataclass
from math import isfinite
import re

from sqlalchemy import insert, select

from .store import market_snapshots, rotation_captures, rotation_watch_reports


def _catalog(sectors):
    if not isinstance(sectors, list) or len(sectors) != 31:
        return None
    by_code = {}
    for index, sector in enumerate(sectors):
        if not isinstance(sector, dict):
            return None
        code, name = sector.get("code"), sector.get("name")
        if not isinstance(code, str) or not re.fullmatch(r"[0-9]{6}\.SI", code):
            return None
        if code in by_code or not isinstance(name, str) or not name.strip():
            return None
        by_code[code] = (index, name)
    return by_code


@dataclass
class _CrossSection:
    pct: list
    count: int
    revision: int
    disputed: bool = False


def _merge_day(selected, day, indices, revision):
    pct = day.get("pct")
    if not isinstance(pct, list) or len(pct) != len(indices):
        return
    if any(v is not None and (type(v) not in (int, float) or not isfinite(v) or v < -100) for v in pct):
        return
    values = [pct[i] for i in indices]
    count = sum(v is not None for v in values)
    current = selected.get(day["date"])
    if current is None or (count, revision) > (current.count, current.revision):
        selected[day["date"]] = _CrossSection(values, count, revision)
    elif count == len(values) == current.count and not revision and not current.revision and current.pct != values:
        # Content-addressed snapshots predating capture tracking have no reliable ordering.
        current.disputed = True


def load_watch_history(store, window_start: str, as_of: str, *, known_by: str | None = None) -> dict:
    """Read snapshots available by known_by, limiting the quote rows themselves to the last close."""
    payload = market_snapshots.c.payload
    query_start = payload[("data", "query", "from")].as_string()
    query_end = payload[("data", "query", "asOf")].as_string()
    statement = (
        select(query_start, query_end, payload[("data", "sectors")], payload[("data", "days")],
               rotation_captures.c.revision)
        .select_from(market_snapshots.outerjoin(rotation_captures))
        .where(payload["kind"].as_string() == "rotation", payload[("data", "source")].as_string() == "Tushare",
               payload[("data", "query", "mode")].as_string() == "tushare",
               query_end.between(window_start, known_by or as_of), query_start <= as_of)
        .order_by(rotation_captures.c.revision.desc().nulls_last(), query_end.desc(), market_snapshots.c.id)
    )
    sectors, codes, selected = [], [], {}
    with store.db.connect() as conn:
        for start, end, catalog, days, revision in conn.execute(statement.execution_options(yield_per=4)):
            by_code = _catalog(catalog)
            if by_code is None or not isinstance(days, list):
                continue
            if not codes:
                codes = sorted(by_code)
                sectors = [{"code": code, "name": by_code[code][1]} for code in codes]
            elif by_code.keys() != set(codes):
                continue
            indices = [by_code[code][0] for code in codes]
            first_day, last_day = max(window_start, start), min(as_of, end)
            for day in days:
                if isinstance(day, dict) and isinstance(day.get("date"), str) and first_day <= day["date"] <= last_day:
                    _merge_day(selected, day, indices, revision or 0)
    return {"sectors": sectors, "days": [
        {"date": d, "pct": [None] * len(codes) if row.disputed else row.pct} for d, row in sorted(selected.items())
    ]}


def get_watch_report(store, next_session: str | None = None) -> dict | None:
    reports = rotation_watch_reports
    query = select(reports.c.payload)
    if next_session is not None:
        query = query.where(reports.c.next_session == next_session)
    else:
        query = query.order_by(reports.c.next_session.desc()).limit(1)
    with store.db.connect() as conn:
        return conn.scalar(query)


def save_watch_report(store, report: dict) -> dict:
    """Keep the original report even when concurrent workers run or source history is revised."""
    session = report["nextSession"]
    reports = rotation_watch_reports
    with store._write() as conn:
        original = conn.scalar(select(reports.c.payload).where(reports.c.next_session == session))
        if original is not None:
            return original
        conn.execute(insert(reports).values(next_session=session, payload=report))
    return report
