"""Publish immutable, exchange-calendar daily inputs for enabled Turtle watches."""
import asyncio
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import logging
import os
from tempfile import TemporaryDirectory
from pathlib import Path
from threading import BoundedSemaphore

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict
from sqlalchemy import Column, JSON, String, Table, insert, select, update
from sqlalchemy.exc import SQLAlchemyError

from market_research import data
from market_research.frameworks.archives import writable_archive_root
from market_research.instruments import exchange_for
from market_research.shared_market import read_source_tables
from market_research.storage import publish_new
from .framework_instances import Symbol, instances
from .market_collection import _read_monitor
from .store import schema

router = APIRouter(prefix="/api/research/framework-instances")
log = logging.getLogger(__name__)
initial_exports = BoundedSemaphore(2)
progress = Table("research_daily_framework_sync", schema,
    Column("id", String(64), primary_key=True), Column("symbol", String(16), nullable=False, index=True),
    Column("state", JSON, nullable=False))


def _key(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def _page(params):
    return _read_monitor("daily-bars", Response(), params)


def _last_session(symbol, start, cutoff, version, read):
    venue = exchange_for(symbol)
    day = cutoff
    while day >= start:
        first = max(start, day - timedelta(days=30))
        calendar = read({"symbols": symbol, "from": first.isoformat(), "to": day.isoformat(),
                         "projection": "source-tables-v1", "part": "trade_cal", "pageSize": "100",
                         "dataVersion": version})
        if calendar["dataVersion"] != version or calendar.get("nextCursor"):
            raise ValueError("交易日历版本或分页与请求不一致。")
        flags = {date.fromisoformat(str(r["cal_date"])): str(r["is_open"])
                 for r in calendar["rows"] if r["exchange"] == venue}
        while day >= first:
            if flags.get(day) == "1":
                return day
            if flags.get(day) != "0":
                raise ValueError("当前版本缺少足以确定最近收盘交易日的本市场日历。")
            day -= timedelta(days=1)
    raise ValueError("所选起点与截止日之间没有已公布的开市日。")


def _save(store, key, symbol, previous, state, candidate=None, target=None):
    # Publishing the file first makes a process interruption recoverable. A second worker
    # cannot install an older calculation over a newer cursor.
    with store._write() as conn:
        current = conn.scalar(select(progress.c.state).where(progress.c.id == key))
        if current != previous:
            return False
        if candidate:
            target.parent.mkdir(parents=True, exist_ok=True)
            try:
                # The HTTP read and validation happened outside the write transaction.
                # Stamp research availability now, under the same lock used by poll().
                envelope = json.loads(candidate.read_bytes())
                envelope["research_published_at"] = datetime.now(timezone.utc).isoformat()
                candidate.write_text(json.dumps(envelope, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
                publish_new(candidate, target)
            except FileExistsError:
                found = data.load_snapshot(target)
                if (found.metadata["data_version"] != state["dataVersion"] or
                        found.metadata["market_data_version"] != state["revision"]):
                    raise ValueError("已归档的同一行情发布版本未通过内容校验。")
        if current is None:
            conn.execute(insert(progress).values(id=key, symbol=symbol, state=state))
        else:
            conn.execute(update(progress).where(progress.c.id == key).values(state=state))
    return True


def _revisions(symbol, state, cutoff, root, read):
    params = {"symbols": symbol, "from": state["t0"], "to": cutoff.isoformat(),
              "projection": "source-revisions-v1", "pageSize": "8"}
    if state.get("revision"):
        params["afterVersion"] = state["revision"]
    try:
        page = read(params)
    except HTTPException:
        if "afterVersion" not in params:
            raise
        # After a database restore the old epoch is no longer a usable cursor.
        del params["afterVersion"]
        page = read(params)
        if page["dataVersion"].split(":")[0] == state["revision"].split(":")[0]:
            raise
    if page["rows"]:
        return [(r["dataVersion"], min(data.cutoff(datetime.fromisoformat(r["publishedAt"])), cutoff)
                 if "afterVersion" in params else cutoff) for r in page["rows"]]
    # A new open day can enter the window without a new release when the calendar
    # was published in advance. Also recover a missing archive from a pinned input.
    if (state.get("evaluated") == cutoff.isoformat() and state.get("status") == "ready"
            and state.get("path") and (root / state["path"]).is_file()):
        return []
    return [(page["dataVersion"], cutoff)]


def sync_scope(store, symbol, t0, source, *, now=None, read=_page, export=read_source_tables):
    cutoff = data.cutoff(now)
    root = writable_archive_root()
    key = _key(symbol, t0, source)
    with store.db.connect() as conn:
        previous = conn.scalar(select(progress.c.state).where(progress.c.id == key))
    state = dict(previous or {}, t0=t0, source=source)

    def commit(**fields):
        nonlocal previous, state
        next_state = {**state, "checkedAt": datetime.now(timezone.utc).isoformat(), **fields}
        ok = _save(store, key, symbol, previous, next_state)
        if ok:
            previous = state = next_state
        return ok
    try:
        for version, as_of in _revisions(symbol, state, cutoff, root, read):
            try:
                day = _last_session(symbol, date.fromisoformat(t0), as_of, version, read)
                # A corrected holiday can remove our last quoted day. Preserve the
                # previous calendar extent so existing instances observe its withdrawal.
                coverage_end = max(day, date.fromisoformat(state.get("coverageThrough") or
                                                           state.get("tradeDate") or day.isoformat()))
                if version == state.get("archivedRevision") and day.isoformat() == state.get("tradeDate") and (
                        state.get("path") and (root / state["path"]).is_file()):
                    if not commit(evaluated=as_of.isoformat(), status="ready", error=None):
                        return
                    continue
                url = os.getenv("MARKET_DATA_URL", "http://127.0.0.1:8091").rstrip("/")
                actual, tables, pinned = export(url, symbol, date.fromisoformat(t0), coverage_end,
                                               check_suspensions=True, data_version=version)
                if actual != source or pinned != version:
                    raise ValueError("行情来源或发布版本与已启用的研究实例不一致。")
                root.mkdir(parents=True, exist_ok=True)
                with TemporaryDirectory(dir=root, prefix=".writing-") as work:
                    candidate = Path(work) / "candidate"
                    frozen = data.write_snapshot(candidate, symbol, date.fromisoformat(t0), coverage_end,
                                                 source, tables, market_data_version=version)
                    digest = frozen.metadata["data_version"]
                    target = root / ("daily-" + _key(key, version, coverage_end.isoformat())) / "snapshot.json"
                    if (digest == state.get("dataVersion") and state.get("path")
                            and (root / state["path"]).is_file()):
                        candidate, target = None, root / state["path"]
                    result = dict(state, status="ready", error=None, revision=version, archivedRevision=version,
                                  tradeDate=day.isoformat(), coverageThrough=coverage_end.isoformat(),
                                  dataVersion=digest, path=target.relative_to(root).as_posix(),
                                  missingSessions=len(frozen.metadata["missing_sessions"]),
                                  conflicts=len(frozen.metadata["suspension_quote_conflicts"]),
                                  evaluated=as_of.isoformat(), checkedAt=datetime.now(timezone.utc).isoformat())
                    if not _save(store, key, symbol, previous, result, candidate, target):
                        return
                    previous = state = result
            except ValueError as exc:
                # An immutable release can be incomplete between daily and factor jobs.
                # Record its failure, then allow the next publication to repair the input.
                if not commit(status="failed", error=str(exc)[:240], revision=version, evaluated=as_of.isoformat()):
                    return
    except (OSError, ValueError, KeyError, HTTPException) as exc:
        log.warning("日线研究同步暂缓 %s %s (%s)", symbol, t0, type(exc).__name__)
        commit(status="failed", error="无法核对共享行情的日线发布记录，下一轮将重试。")


def enabled_scopes(store):
    with store.db.connect() as conn:
        definitions = conn.scalars(select(instances.c.definition).where(instances.c.enabled.is_(True),
            instances.c.definition["frameworkId"].as_string() == "turtle")).all()
    return sorted({(d["symbol"], d["t0"], d["source"]) for d in definitions})


class ArchiveStart(BaseModel):
    model_config = ConfigDict(extra="forbid")
    start: date


@router.post("/{symbol}/daily-archive")
def initialise_archive(symbol: Symbol, body: ArchiveStart, request: Request):
    now = datetime.now(timezone.utc)
    end = data.cutoff(now)
    if body.start > end:
        raise HTTPException(422, "请选择已经收盘的研究起算日。")
    if not initial_exports.acquire(blocking=False):
        raise HTTPException(429, "已有两份日线归档正在读取，请稍后重试。")
    try:
        t0 = body.start.isoformat()
        page = _page({"symbols": symbol, "from": t0, "to": end.isoformat(), "part": "daily",
                      "projection": "source-tables-v1", "pageSize": "1"})
        if not page.get("rows"):
            raise HTTPException(404, "共享行情服务尚未发布这只股票在所选区间的日线。")
        source = page.get("source")
        if not source:
            raise HTTPException(409, "这段日线涉及多个来源，无法归入同一研究版本。")
        store = request.app.state.store
        sync_scope(store, symbol, t0, source, now=now)
        with store.db.connect() as conn:
            state = conn.scalar(select(progress.c.state).where(progress.c.id == _key(symbol, t0, source)))
        if not state or state["status"] != "ready":
            raise HTTPException(409, (state or {}).get("error") or "该股的日线归档尚未就绪。")
        return {k: state[k] for k in ("t0", "source", "tradeDate", "dataVersion")}
    finally:
        initial_exports.release()


@router.get("/{symbol}/daily-sync")
def statuses(symbol: Symbol, request: Request):
    with request.app.state.store.db.connect() as conn:
        rows = conn.scalars(select(progress.c.state).where(progress.c.symbol == symbol)).all()
    keys = ("t0", "source", "status", "tradeDate", "coverageThrough", "dataVersion", "revision",
            "missingSessions", "conflicts", "checkedAt", "error")
    return {"items": [{k: r.get(k) for k in keys} for r in sorted(rows, key=lambda r: (r["t0"], r["source"]))]}


async def monitor_daily_frameworks(store, stop):
    while not stop.is_set():
        try:
            for scope in await asyncio.to_thread(enabled_scopes, store):
                if stop.is_set():
                    return
                await asyncio.to_thread(sync_scope, store, *scope)
        except (SQLAlchemyError, OSError, KeyError, ValueError):
            log.exception("日线研究归档同步失败")
        try:
            await asyncio.wait_for(stop.wait(), timeout=60)
        except TimeoutError:
            pass
