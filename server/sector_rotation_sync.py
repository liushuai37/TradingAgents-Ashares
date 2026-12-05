"""Assemble a stock's SW2021 industry window entirely from one shared publication."""

import asyncio
import contextlib
import logging
import math
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache

from fastapi import APIRouter, HTTPException, Request, Response
from sqlalchemy import select

from market_research.data import SHANGHAI
from market_research.frameworks.sector_rotation import BENCHMARK, ID, digest

from .framework_instances import Symbol, instances
from .framework_window_jobs import SyncBody, WindowJobs
from .market_collection import _read_monitor
from .rotation_watch_service import PUBLISH_TIME
from .sector_rotation import ingest

router = APIRouter(prefix="/api/research/framework-instances")
log = logging.getLogger(__name__)
FIRST = date(2021, 12, 13)


class MissingCoverage(Exception):
    """The selected publication lacks source data needed for an observation."""


def cutoff(now):
    local = now.astimezone(SHANGHAI)
    return local.date() if local.time() >= PUBLISH_TIME else local.date() - timedelta(days=1)


queue = WindowJobs("research_sector_sync", cutoff, FIRST)


def _read(endpoint, params):
    return _read_monitor(endpoint, Response(), params)


def page(read, endpoint, params, version=None):
    response = read(
        endpoint, {**params, "pageSize": "1000", **({"dataVersion": version} if version else {})}
    )
    if (
        not response.get("dataVersion")
        or version is not None
        and response["dataVersion"] != version
        or response.get("nextCursor")
        or not isinstance(response.get("rows"), list)
    ):
        raise ValueError("行业归档的分页或行情发布水位不完整。")
    return response["dataVersion"], response["rows"]


def sessions(read, day):
    start = max(FIRST, day - timedelta(days=50))
    version, rows = page(
        read,
        "daily-bars",
        {
            "symbols": BENCHMARK,
            "from": str(start),
            "to": str(day),
            "projection": "source-tables-v1",
            "part": "trade_cal",
        },
    )
    flags = {}
    for row in rows:
        key = date.fromisoformat(row["cal_date"])
        if (
            row["exchange"] != "SSE"
            or key in flags
            or not start <= key <= day
            or str(row["is_open"]) not in {"0", "1"}
        ):
            raise ValueError("申万行业轮动的交易日历无效。")
        flags[key] = str(row["is_open"])
    cursor, days = day, []
    while cursor >= start and len(days) < 11:
        if cursor not in flags:
            raise MissingCoverage("共享行情尚未发布覆盖所选日期的完整上交所交易日历。")
        if flags[cursor] == "1":
            days.append(str(cursor))
        cursor -= timedelta(days=1)
    if not days or len(days) < 11 and start > FIRST:
        raise MissingCoverage("共享行情缺少行业窗口所需的开市日。")
    return version, tuple(reversed(days))


def value(raw):
    if raw is None:
        return None
    n = float(raw)
    if not math.isfinite(n):
        raise ValueError("行业行情含无效数值。")
    return n


def market_window(read, version, days):
    _, catalog = page(read, "indices", {"kind": "sw_l1"}, version)
    sectors = [{"code": r["indexCode"], "name": r["name"]} for r in catalog if r["kind"] == "sw_l1"]
    if len(sectors) != 31 or len(catalog) != 31 or len({r["code"] for r in sectors}) != 31:
        raise MissingCoverage("共享行情在此版本尚未发布完整的 31 个申万一级行业目录。")
    sectors.sort(key=lambda s: s["code"])
    indices = {s["code"]: i for i, s in enumerate(sectors)}
    rows = {
        d: {
            "date": d,
            "pct": [None] * 31,
            "close": [None] * 31,
            "amount": [None] * 31,
            "benchmarkClose": None,
        }
        for d in days
    }
    bounds = {"from": days[0], "to": days[-1]}
    _, quotes = page(read, "index-daily-bars", {**bounds, "kind": "sw_l1"}, version)
    seen = set()
    for r in quotes:
        d, code = r["tradeDate"], r["indexCode"]
        if (
            d not in rows
            or code not in indices
            or (d, code) in seen
            or r["kind"] != "sw_l1"
            or r["amountUnit"] != "10000_CNY"
            or r["priceUnit"] != "index_points"
        ):
            raise ValueError("行业行情的单位、交易日期或代码与目录不匹配。")
        seen.add((d, code))
        for col, field in (("pct", "reportedPctChange"), ("close", "close"), ("amount", "amount")):
            rows[d][col][indices[code]] = value(r.get(field))
    if not any(any(pct is not None for pct in r["pct"]) for r in rows.values()):
        raise MissingCoverage("共享行情缺少申万日线的原始涨跌幅，当前版本无法核实排名。")
    _, benchmark = page(
        read, "index-daily-bars", {**bounds, "symbols": BENCHMARK, "kind": "broad"}, version
    )
    seen.clear()
    for r in benchmark:
        d = r["tradeDate"]
        if (
            r["indexCode"] != BENCHMARK
            or r["kind"] != "broad"
            or r["priceUnit"] != "index_points"
            or d in seen
            or d not in rows
        ):
            raise ValueError("沪深300行情范围或单位与请求不一致。")
        seen.add(d)
        rows[d]["benchmarkClose"] = value(r["close"])
    return sectors, rows


@lru_cache(maxsize=4)
def _published_market(version, days):
    return market_window(_read, version, days)


def collect(symbol, day, read=_read):
    version, days = sessions(read, day)
    sectors, rows = (
        _published_market(version, days) if read is _read else market_window(read, version, days)
    )
    _, members = page(
        read,
        "industry-memberships",
        {"symbols": symbol, "from": days[0], "asOf": days[-1]},
        version,
    )
    codes = {s["code"] for s in sectors}
    assignments, unknown = {d: set() for d in days}, set()
    for r in members:
        code, start, end = r["indexCode"], r["effectiveFrom"], r["effectiveToExclusive"]
        if (
            r["symbol"] != symbol
            or code not in codes
            or r["classificationVersion"] != "tushare-index_member_all"
            or date.fromisoformat(start).isoformat() != start
            or end is not None
            and (date.fromisoformat(end).isoformat() != end or end < start)
        ):
            raise ValueError("归属记录的来源、证券、分类或有效日期不符。")
        for d in days:
            if start <= d and (end is None or d < end):
                if end is None and r.get("sourceIsNew") != "Y":
                    unknown.add(d)
                else:
                    assignments[d].add(code)
    records = [
        {**rows[d], "industryCodes": sorted(assignments[d]) if d not in unknown else []}
        for d in days
    ]
    payload = {
        "source": "market-data-service",
        "symbol": symbol,
        "benchmark": BENCHMARK,
        "asOf": days[-1],
        "sectors": sectors,
        "days": records,
    }
    ref = {
        "kind": "market",
        "dataVersion": version,
        "receiptId": digest([version, payload]),
        "calendar": "SSE",
        "classification": "SW2021",
        "membershipSource": "index_member_all",
    }
    return payload, ref


def sync_one(store, *, read=_read, now=lambda: datetime.now(UTC)):
    claim = queue.claim(store, now())
    if not claim:
        return False
    row, key, lease, state = claim
    packet = None
    try:
        packet = collect(row.symbol, date.fromisoformat(row.day), read)
    except (MissingCoverage, HTTPException) as exc:
        state.update(
            state="unavailable", reason=exc.detail if isinstance(exc, HTTPException) else str(exc)
        )
    except (KeyError, TypeError, ValueError, OverflowError) as exc:
        state.update(state="failed", reason=f"共享行情校验失败。{exc}")
    retrieved = now()
    with store._write() as conn:
        if not queue.owns(conn, key, lease):
            return False
        if packet:
            payload, ref = packet
            try:
                snap = ingest(
                    conn,
                    payload,
                    retrieved_at=retrieved,
                    recorded_at=now(),
                    source_ref=ref,
                    mode="tushare",
                )
                days = snap["snapshot"]["rows"]
                complete = sum(
                    r["coverage"] == "complete" and r["benchmarkClose"] is not None for r in days
                )
                state.update(
                    state="complete" if complete == len(days) else "partial",
                    completedDays=len(days),
                    totalDays=len(days),
                    completeCoverageDays=complete,
                    stateId=snap["stateId"],
                    lastSession=snap["asOf"],
                    dataVersion=ref["dataVersion"],
                )
                if complete != len(days):
                    state["reason"] = (
                        f"{len(days) - complete} 个开市日的行业涨跌幅、所属行业或基准有缺项。"
                    )
            except (KeyError, TypeError, ValueError) as exc:
                state.update(state="failed", reason=f"研究归档校验失败。{exc}")
        queue.finish(conn, key, state, {}, now())
    return True


def schedule_watches(store, now):
    with store._write() as conn:
        for symbol in conn.scalars(
            select(instances.c.symbol)
            .where(
                instances.c.enabled.is_(True),
                instances.c.definition["frameworkId"].as_string() == ID,
            )
            .distinct()
        ):
            queue.schedule(conn, symbol, cutoff(now), now)


async def monitor_sector_rotation(store, stop):
    next_scan = 0
    while not stop.is_set():
        try:
            now = datetime.now(UTC)
            if now.timestamp() >= next_scan:
                await asyncio.to_thread(schedule_watches, store, now)
                next_scan = now.timestamp() + 60
            busy = await asyncio.to_thread(sync_one, store)
        except Exception:
            log.exception("行业轮动同步未完成")
            busy = False
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=0.25 if busy else 5)


@router.get("/{symbol}/rotation-sync")
def status(symbol: Symbol, request: Request, asOf: date | None = None):
    key = str(asOf or cutoff(datetime.now(UTC)))
    with request.app.state.store.db.connect() as conn:
        return queue.status(conn, symbol, key)


@router.post("/{symbol}/rotation-sync", status_code=202)
def submit(symbol: Symbol, body: SyncBody, request: Request):
    try:
        with request.app.state.store._write() as conn:
            return queue.schedule(conn, symbol, body.asOf, datetime.now(UTC), manual=True)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
