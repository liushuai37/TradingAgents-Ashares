"""Read local complete minute observations and consume the configured shared market service."""
import asyncio
from datetime import date, datetime, time
from http.client import HTTPException as HTTPTransportError
import logging
import os
from pathlib import Path
import sqlite3
from urllib.error import HTTPError
import zlib

from fastapi import APIRouter, HTTPException, Query, Request
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from market_research.minute_feed import FeedGap
from .framework_instances import Symbol, instances
from .market_collection import SHANGHAI
from .position_monitor import _market_phase

router = APIRouter(prefix="/api/research/minutes")
logger = logging.getLogger(__name__)


def location(store):
    path = os.getenv("RESEARCH_MINUTE_RESEARCH_DB")
    if not path:
        url = store.db.url
        folder = (Path(url.database).resolve().parent if url.get_backend_name() == "sqlite" and url.database
                  and url.database != ":memory:" else Path(__file__).resolve().parents[1] / ".research")
        path = folder / "framework-minutes.sqlite"
    return Path(path), os.getenv("MARKET_DATA_URL", "http://127.0.0.1:8091").rstrip("/")


def access(store, symbol, day, operation, **kwargs):
    from market_research import minute_structure
    if day > datetime.now(SHANGHAI).date():
        raise HTTPException(422, "交易日不能晚于上海当地日期。")
    path, service = location(store)
    if operation != "sync" and not path.is_file():
        raise HTTPException(404, "尚未同步此交易日的分钟观察。")
    try:
        if operation == "sync":
            path.parent.mkdir(parents=True, exist_ok=True)
        return getattr(minute_structure, operation)(path, service, symbol, day.isoformat(), **kwargs)
    except FeedGap as exc:
        raise HTTPException(409, "行情修订历史出现缺口，需要从共享服务重建该日快照。") from exc
    except KeyError as exc:
        if operation == "sync":
            raise HTTPException(502, "行情服务返回了缺少字段的分钟记录。") from exc
        raise HTTPException(404, "本地没有所请求的完整分钟版本。") from exc
    except ValueError as exc:
        if operation == "sync":
            raise HTTPException(502, "行情服务返回了无效的分钟数据。") from exc
        raise HTTPException(422, str(exc)) from exc
    except (HTTPTransportError, OSError, sqlite3.Error) as exc:
        if isinstance(exc, HTTPError):
            exc.close()
        logger.warning("分钟行情读取失败 %s %s (%s)", symbol, day, type(exc).__name__)
        raise HTTPException(503, "分钟行情服务或本地分钟存储暂不可用。") from exc


@router.post("/{symbol}/{day}/sync")
def sync(symbol: Symbol, day: date, request: Request, resnapshot: bool = False):
    return access(request.app.state.store, symbol, day, "sync", resnapshot=resnapshot)


@router.get("/{symbol}/{day}")
def state(symbol: Symbol, day: date, request: Request, dataVersion: str | None = None,
          generation: int | None = Query(None, ge=1), knownAt: datetime | None = None):
    return access(request.app.state.store, symbol, day, "read_state", data_version=dataVersion,
                  generation=generation, known_at=knownAt.isoformat() if knownAt else None)


@router.get("/{symbol}/{day}/events")
def events(symbol: Symbol, day: date, request: Request, dataVersion: str | None = None,
           generation: int | None = Query(None, ge=1), after: int = Query(0, ge=0),
           limit: int = Query(50, ge=1, le=100), knownAt: datetime | None = None):
    return access(request.app.state.store, symbol, day, "read_events", data_version=dataVersion,
                  generation=generation, after=after, limit=limit, known_at=knownAt.isoformat() if knownAt else None)


def _historical_packet(store, symbol, day, operation, **kwargs):
    from market_research import minute_recovery
    if day > datetime.now(SHANGHAI).date():
        raise HTTPException(422, "交易日不能晚于上海当地日期。")
    journal, service = location(store)
    path = journal.with_name(journal.stem + "-recovery.sqlite")
    try:
        if operation == "sync":
            path.parent.mkdir(parents=True, exist_ok=True)
        return getattr(minute_recovery, operation)(path, service, symbol, day.isoformat(), **kwargs)
    except minute_recovery.Unavailable as exc:
        reason = f"（{exc.reason}）" if exc.reason else ""
        raise HTTPException(410 if exc.state == "expired" else 409,
                            f"共享服务历史分钟包当前状态为 {exc.state}{reason}。") from exc
    except HTTPError as exc:
        exc.close()
        if exc.code in (401,403):
            raise HTTPException(403, "共享服务拒绝读取历史分钟包。") from exc
        raise HTTPException(503, f"共享服务的历史分钟包读取失败（HTTP {exc.code}）。") from exc
    except KeyError as exc:
        if operation == "sync":
            raise HTTPException(502, "共享服务的历史分钟包缺少必要字段。") from exc
        raise HTTPException(404, "尚无此股票、交易日和已知时点的归档分钟包。") from exc
    except (ValueError, TypeError, zlib.error) as exc:
        raise HTTPException(502 if operation=="sync" else 422, str(exc)) from exc
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "同一历史包版本与已留存证据内容不一致。") from exc
    except (HTTPTransportError, OSError, sqlite3.Error) as exc:
        raise HTTPException(503, "历史分钟包来源或本地归档暂不可用。") from exc


@router.post("/{symbol}/{day}/recovery/sync")
def sync_recovery(symbol: Symbol, day: date, request: Request):
    return _historical_packet(request.app.state.store, symbol, day, "sync")


@router.get("/{symbol}/{day}/recovery/versions")
def recovery_versions(symbol: Symbol, day: date, request: Request, knownAt: datetime | None = None):
    return _historical_packet(request.app.state.store, symbol, day, "list_versions",
                              known_at=knownAt.isoformat() if knownAt else None)


@router.get("/{symbol}/{day}/recovery")
def read_recovery(symbol: Symbol, day: date, request: Request, dataVersion: str | None = None,
                  ruleVersion: str | None = None, knownAt: datetime | None = None, through: datetime | None = None):
    return _historical_packet(request.app.state.store, symbol, day, "read", data_version=dataVersion,
                              rule_version=ruleVersion, known_at=knownAt.isoformat() if knownAt else None,
                              through=through.isoformat() if through else None)


def retained_minute(store, symbol, day):
    cutoff = min(datetime.now(SHANGHAI), datetime.combine(day, time.max, SHANGHAI))
    try:
        value = access(store, symbol, day, "read_state", known_at=cutoff.isoformat())
    except HTTPException as exc:
        if exc.status_code != 404:
            raise
        raise HTTPException(409, "截至研究日期，系统尚未读到该股票当日的分钟行情版本。") from exc
    if not value.get("barCount") or value["status"] != "observed":
        raise HTTPException(409, "此交易日截至研究时点缺少可用的分钟行情发布记录。")
    counts = value["counts"]
    return {**value, "asOf": day.isoformat(), "frameworkId": "chanlun",
            "summary": {"counts": {**counts, "bars": value["barCount"]},
                        "strokeStructureCounts": {"centers": counts["strokeCenters"], "moves": counts["strokeMoves"]}}}


def enabled_symbols(store):
    with store.db.connect() as conn:
        return sorted({row.symbol for row in conn.execute(select(instances).where(instances.c.enabled.is_(True)))
                       if row.definition["samplingPeriod"] == "1m"})


async def poll_minutes(store, stop, local):
    """One pass over enabled instances using one published calendar check per exchange."""
    clock = local.time()
    if clock < time(9, 31) or time(11, 35) < clock < time(13, 1):
        return
    symbols = await asyncio.to_thread(enabled_symbols, store)
    phases = {}
    ready = []
    for symbol in symbols:
        if stop.is_set():
            return
        exchange = symbol[-2:]
        if exchange not in phases:
            try:
                phases[exchange] = await asyncio.to_thread(_market_phase, symbol, local)
            except (HTTPException, KeyError, ValueError, TypeError):
                phases[exchange] = "calendar_unknown"
                logger.warning("分钟同步无法读取交易日历 %s %s", exchange, local.date())
        if phases[exchange] in {"trading", "lunch", "post_close"}:
            ready.append(symbol)
    pending = iter(ready)

    async def consume():
        for symbol in pending:
            if stop.is_set():
                return
            args = store, symbol, local.date(), "sync"
            try:
                try:
                    await asyncio.to_thread(access, *args, cancelled=stop.is_set)
                except HTTPException as exc:
                    gap = exc.__cause__
                    if stop.is_set() or not isinstance(gap, FeedGap) or not gap.had_cursor:
                        raise
                    # Recover an expired cursor once. If the day itself expired there is no
                    # cursor on the new generation; later polls preserve its recorded gap.
                    await asyncio.to_thread(access, *args, resnapshot=True, cancelled=stop.is_set)
            except HTTPException as exc:
                if not stop.is_set():
                    logger.warning("分钟框架同步暂停 %s %s", symbol, exc.detail)
    await asyncio.gather(*(consume() for _ in range(min(len(ready), 4))))


async def monitor_minutes(store, stop):
    stopped = asyncio.create_task(stop.wait())
    try:
        while not stop.is_set():
            local = datetime.now(SHANGHAI)
            poll = asyncio.create_task(poll_minutes(store, stop, local))
            try:
                await asyncio.wait({poll, stopped}, return_when=asyncio.FIRST_COMPLETED)
                if stop.is_set():
                    return
                await poll
            except SQLAlchemyError:
                logger.exception("无法读取已启用的分钟框架实例")
            finally:
                if not poll.done():
                    poll.cancel()
                await asyncio.gather(poll, return_exceptions=True)
            # Late source publications can arrive after the 15:05 Java closing review.
            interval = 900 if local.time() > time(15, 10) else 60
            await asyncio.wait({stopped}, timeout=interval)
    finally:
        stopped.cancel()
        await asyncio.gather(stopped, return_exceptions=True)
