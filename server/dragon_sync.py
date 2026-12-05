"""Collect stock-specific post-close disclosure windows through the shared market service."""
import asyncio
import hashlib
import json
import logging
import re
from datetime import date, datetime, timedelta, timezone
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict
from sqlalchemy import JSON, BigInteger, Column, String, Table, insert, select, update

from market_research.data import SHANGHAI
from market_research.instruments import exchange_for
from .dragon_disclosures import ingest
from .framework_instances import Symbol, instances
from .market_collection import _read_monitor
from .store import schema

router = APIRouter(prefix="/api/research/framework-instances")
log = logging.getLogger(__name__)
jobs = Table("research_dragon_sync", schema,
    Column("symbol", String(16), primary_key=True), Column("day", String(10), primary_key=True),
    Column("due", BigInteger, nullable=False, index=True), Column("lease", String(32)),
    Column("state", JSON, nullable=False), Column("work", JSON, nullable=False))
TERMINAL = {"complete", "partial", "unavailable", "failed"}
NO_SEATS = {"permission", "no_authorized_account"}
REASONS = {"feed_disabled": "行情采集未启用。", "no_authorized_account": "没有为此接口配置行情账号。",
           "permission": "来源拒绝读取该接口。", "rate": "来源限制请求频率。", "token": "行情凭据不可用。"}


def cutoff(now):
    local = now.astimezone(SHANGHAI)
    return local.date() if local.hour >= 18 else local.date() - timedelta(days=1)


def _where(symbol, day):
    return (jobs.c.symbol == symbol) & (jobs.c.day == day)


def _empty(symbol, day):
    return {"symbol": symbol, "asOf": day, "state": "idle", "completedDays": 0, "totalDays": 0}


def schedule(conn, symbol, day, now, *, manual=False):
    if not re.fullmatch(r"\d{6}\.(?:SH|SZ|BJ)", symbol) or day > cutoff(now):
        raise ValueError("请选择有效股票和已到盘后采集时间的日期。")
    key = day.isoformat()
    old = conn.execute(select(jobs).where(_where(symbol, key))).first()
    if old:
        if old.state["state"] not in TERMINAL:
            return old.state
        if int(now.timestamp()) < old.due and not (manual and old.state["state"] in {"failed", "unavailable"}):
            return old.state
    state = {**_empty(symbol, key), "state": "queued", "updatedAt": now.isoformat()}
    values = dict(state=state, work={}, lease=None, due=int(now.timestamp()))
    if old:
        conn.execute(update(jobs).where(_where(symbol, key)).values(**values))
    else:
        conn.execute(insert(jobs).values(symbol=symbol, day=key, **values))
    return state


class SyncBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    asOf: date


@router.get("/{symbol}/dragon-sync")
def status(symbol: Symbol, request: Request, asOf: date | None = None):
    key = (asOf or cutoff(datetime.now(timezone.utc))).isoformat()
    with request.app.state.store.db.connect() as conn:
        return conn.scalar(select(jobs.c.state).where(_where(symbol, key))) or _empty(symbol, key)


@router.post("/{symbol}/dragon-sync", status_code=202)
def submit(symbol: Symbol, body: SyncBody, request: Request):
    try:
        with request.app.state.store._write() as conn:
            return schedule(conn, symbol, body.asOf, datetime.now(timezone.utc), manual=True)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


def _source(method, endpoint, params):
    return _read_monitor(endpoint, Response(), params, method=method)


def _calendar(symbol, day, call):
    start = day - timedelta(days=40)
    page = call("GET", "daily-bars", {"symbols": symbol, "from": start.isoformat(), "to": day.isoformat(),
                "projection": "source-tables-v1", "part": "trade_cal", "pageSize": "100"})
    version = page.get("dataVersion")
    if not version or page.get("nextCursor") or not isinstance(page.get("rows"), list):
        raise ValueError("交易日历未提供完整的已归档版本。")
    flags = {}
    for r in page["rows"]:
        session = date.fromisoformat(r["cal_date"])
        flag = str(r["is_open"])
        if (r["exchange"] != exchange_for(symbol) or session in flags or not start <= session <= day
                or flag not in ("0", "1")):
            raise ValueError("归档日历的市场、日期或开市标记异常。")
        flags[session] = flag
    sessions = []
    cursor = day
    while cursor >= start and len(sessions) < 10:
        if cursor not in flags:
            raise ValueError("交易所日历覆盖不足，无法确定最近十个开市日。")
        if flags[cursor] == "1":
            sessions.append(cursor.isoformat())
        cursor -= timedelta(days=1)
    if len(sessions) != 10:
        raise ValueError("交易所日历覆盖不足十个开市日。")
    return {"days": sessions[::-1], "calendarVersion": version, "packets": {}}


def _digest(value):
    data = json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    return hashlib.sha256(data.encode()).hexdigest()


class SourceUnavailable(Exception):
    """A source or collection job has explicitly reported that it cannot serve the request."""


def _packet(call, symbol, day, dataset, old, now):
    params = {"symbol": symbol, "tradeDate": day, "dataset": dataset}
    if old and old.get("requestId"):
        params["requestId"] = old["requestId"]
    packet = call("GET" if "requestId" in params else "POST", "dragon-disclosures", params)
    state, reason = packet["state"], packet.get("reason")
    if state != "unavailable" and (
            packet.get("dataset") != dataset or packet.get("symbol") != symbol or packet.get("from") != day
            or packet.get("to") != day or not re.fullmatch(r"dragon-\d{8}T\d{2}", packet.get("requestId") or "")
            or ("requestId" in params and packet["requestId"] != params["requestId"])):
        raise ValueError("龙虎榜回执范围或请求编号不一致。")
    if state in {"unavailable", "blocked", "failed"}:
        if dataset == "top_inst" and reason in NO_SEATS:
            return {"state": "missing", "reason": reason, "requestId": packet.get("requestId")}
        raise SourceUnavailable(REASONS.get(reason, "行情任务未成功，状态为 " + state + "。"))
    if state in {"queued", "running"}:
        return {"state": state, "requestId": packet["requestId"]}
    rows = packet.get("rows")
    if (state != "complete" or not packet.get("source") or packet.get("nextCursor") or not isinstance(rows, list)
            or _digest(rows) != packet.get("dataVersion")
            or any(not isinstance(r, dict) or r.get("ts_code") != symbol or r.get("trade_date") != day.replace("-", "") for r in rows)):
        raise ValueError("龙虎榜回执未通过完整性或内容摘要校验。")
    retrieved = datetime.fromisoformat(packet["availableAt"])
    if retrieved.utcoffset() is None or retrieved > now + timedelta(seconds=2):
        raise ValueError("龙虎榜来源取得时间无效。")
    return packet


def advance(state, work, call, now):
    symbol, day = state["symbol"], date.fromisoformat(state["asOf"])
    if not work:
        work.update(_calendar(symbol, day, call))
    days, packets = work["days"], work["packets"]
    state.update(state="running", totalDays=len(days), completedDays=0)
    for session in days:
        pair = packets.setdefault(session, {})
        for dataset in ("top_list", "top_inst"):
            if dataset == "top_inst":
                listing = pair["top_list"]
                if listing["state"] != "complete" or not listing["rows"]:
                    break
            old = pair.get(dataset)
            if not old or old["state"] not in {"complete", "missing"}:
                pair[dataset] = _packet(call, symbol, session, dataset, old, now())
        listing = pair["top_list"]
        if listing["state"] == "complete" and (
                not listing["rows"] or pair.get("top_inst", {}).get("state") in {"complete", "missing"}):
            state["completedDays"] += 1
    if state["completedDays"] != len(days):
        return None
    payload = dict(symbol=symbol, asOf=day.isoformat(), tradingDays=days, disclosures=[], seats=[], missingSeatDays=[])
    refs, sources, retrieved = [], set(), []
    for session in days:
        for dataset, packet in packets[session].items():
            ref = {"date": session, "dataset": dataset, **{k: packet[k] for k in
                   ("requestId", "state", "reason", "source", "dataVersion", "availableAt") if k in packet}}
            refs.append(ref)
            if packet["state"] == "missing":
                payload["missingSeatDays"].append(session)
            else:
                sources.add(packet["source"])
                retrieved.append(datetime.fromisoformat(packet["availableAt"]))
                payload["disclosures" if dataset == "top_list" else "seats"].extend(packet["rows"])
    if len(sources) != 1:
        raise ValueError("窗口中的榜单与席位来自不同的行情源。")
    payload["source"] = sources.pop()
    payload["notes"] = ["按上市交易所日历核对完整日榜；榜单和席位金额单位为元。"]
    ref = {"kind": "market", "calendarVersion": work["calendarVersion"], "receipts": refs}
    ref["receiptId"] = _digest([symbol, day.isoformat(), ref])
    return payload, ref, max(retrieved)


def sync_one(store, *, call=_source, now=lambda: datetime.now(timezone.utc)):
    stamp = int(now().timestamp())
    with store._write() as conn:
        row = conn.execute(select(jobs).where(jobs.c.due <= stamp,
            jobs.c.state["state"].as_string().in_(("queued", "running"))).order_by(jobs.c.due, jobs.c.symbol).limit(1)).first()
        if not row:
            return False
        key, lease = _where(row.symbol, row.day), uuid4().hex
        state = {**row.state, "state": "running", "updatedAt": now().isoformat()}
        conn.execute(update(jobs).where(key).values(lease=lease, state=state, due=stamp+300))
    packet = None
    try:
        packet = advance(state, row.work, call, now)
    except (SourceUnavailable, HTTPException) as exc:
        state.update(state="unavailable", reason=exc.detail if isinstance(exc, HTTPException) else str(exc))
    except KeyError:
        state.update(state="failed", reason="行情日历或披露回执缺少必要字段。")
    except (ValueError, TypeError, OverflowError) as exc:
        state.update(state="failed", reason=str(exc))
    with store._write() as conn:
        if conn.scalar(select(jobs.c.lease).where(key)) != lease:
            return False
        at = now()
        if packet:
            payload, ref, retrieved = packet
            try:
                with conn.begin_nested():
                    snap = ingest(conn, payload, retrieved_at=retrieved, recorded_at=at, source_ref=ref, mode="tushare")
                state.update(state="partial" if payload["missingSeatDays"] else "complete", stateId=snap["stateId"])
                if payload["missingSeatDays"]:
                    state["reason"] = "日榜已归档，部分上榜日的席位接口不可用。"
            except ValueError as exc:
                state.update(state="failed", reason=str(exc))
        state["updatedAt"] = at.isoformat()
        terminal = state["state"] in TERMINAL
        conn.execute(update(jobs).where(key).values(state=state, work={} if terminal else row.work, lease=None,
                     due=int(at.timestamp()) + (3600 if terminal else 5)))
    return True


def schedule_watches(store, now):
    with store._write() as conn:
        symbols = conn.scalars(select(instances.c.symbol).where(instances.c.enabled.is_(True),
            instances.c.definition["frameworkId"].as_string() == "dragon-tiger").distinct()).all()
        for symbol in symbols:
            schedule(conn, symbol, cutoff(now), now)


async def monitor_dragon(store, stop):
    from .dragon_research_import import import_history
    next_scan = 0
    backfill = True
    while not stop.is_set():
        try:
            now = datetime.now(timezone.utc)
            if now.timestamp() >= next_scan:
                if backfill:
                    backfill = (await asyncio.to_thread(import_history, store)) == 32
                await asyncio.to_thread(schedule_watches, store, now)
                next_scan = now.timestamp() + 60
            busy = await asyncio.to_thread(sync_one, store)
        except Exception:
            log.exception("龙虎榜同步任务未完成")
            busy = False
        try:
            await asyncio.wait_for(stop.wait(), timeout=1 if busy else 5)
        except TimeoutError:
            pass
