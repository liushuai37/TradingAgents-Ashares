"""Immutable market and account observations with a common information cutoff."""
from datetime import date, datetime, time, timezone
import hashlib
import json
from typing import Annotated, Literal
import zlib

from fastapi import APIRouter, Header, HTTPException, Path, Query, Request
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, ConfigDict
from sqlalchemy import Column, ForeignKey, Index, LargeBinary, String, Table, insert, select

from .market_collection import SHANGHAI
from .store import schema

router = APIRouter()
Mode = Literal["offline", "tushare"]
SnapshotId = Annotated[str, Path(pattern=r"^[0-9a-f]{64}$")]
snapshots = Table("research_cockpit_snapshots", schema,
    Column("id", String(64), primary_key=True), Column("mode", String(12), nullable=False),
    Column("trade_date", String(10), nullable=False), Column("known_at", String(32), nullable=False),
    Column("captured_at", String(32), nullable=False), Column("payload", LargeBinary, nullable=False),
    Column("request_key", String(160), nullable=True, unique=True), Column("request_hash", String(64)))
Index("research_cockpit_by_date", snapshots.c.mode, snapshots.c.trade_date, snapshots.c.captured_at)
capture_requests = Table("research_cockpit_capture_requests", schema,
    Column("request_key", String(160), primary_key=True), Column("request_hash", String(64), nullable=False),
    Column("snapshot", String(64), ForeignKey("research_cockpit_snapshots.id"), nullable=False))
run_context = Table("research_run_cockpit", schema,
    Column("task", String(36), ForeignKey("research_session_runs.task"), primary_key=True),
    Column("snapshot", String(64), ForeignKey("research_cockpit_snapshots.id"), nullable=False))


class Capture(BaseModel):
    model_config = ConfigDict(extra="forbid")
    mode: Mode
    asOf: date
    knownAt: datetime | None = None


def stamp(instant):
    return instant.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()


def decode(row):
    try:
        raw = zlib.decompress(row.payload)
        if hashlib.sha256(raw).hexdigest() != row.id:
            raise ValueError("digest mismatch")
        return {"id": row.id, **json.loads(raw)}
    except (ValueError, zlib.error) as error:
        raise HTTPException(409, "驾驶舱快照完整性校验失败。") from error


def read_captured(store, ref):
    with store.db.connect() as conn:
        row = conn.execute(select(snapshots.c.id, snapshots.c.payload).where(snapshots.c.id == ref)).first()
    if row is None:
        raise HTTPException(404, "未找到驾驶舱快照。")
    return decode(row)


def duplicate(conn, key, fingerprint):
    if key:
        row = conn.execute(select(snapshots.c.id, snapshots.c.payload, capture_requests.c.request_hash)
                           .join_from(capture_requests, snapshots, capture_requests.c.snapshot == snapshots.c.id)
                           .where(capture_requests.c.request_key == key)).first()
        if row is None:
            # Early archives stored their first request key directly on the snapshot.
            row = conn.execute(select(snapshots.c.id, snapshots.c.payload, snapshots.c.request_hash)
                               .where(snapshots.c.request_key == key)).first()
        if row and row.request_hash != fingerprint:
            raise HTTPException(409, "该幂等键已用于其他驾驶舱快照请求。")
        if row:
            return decode(row)
    return None


def capture(store, body, key=None):
    from .cockpit_market import market_view
    from .cockpit_portfolio import portfolio_section

    now = datetime.now(timezone.utc)
    day_end = datetime.combine(body.asOf, time.max, SHANGHAI)
    known = body.knownAt or min(now, day_end)
    if (body.asOf > now.astimezone(SHANGHAI).date() or known.tzinfo is None
            or known > now or known.astimezone(SHANGHAI).date() != body.asOf):
        raise HTTPException(422, "快照知识时点须为观察日内已发生的带时区时间。")
    fingerprint = hashlib.sha256(canonical(body.model_dump(mode="json"))).hexdigest()
    if key:
        with store.db.connect() as conn:
            if existing := duplicate(conn, key, fingerprint):
                return existing
    market = market_view(body.asOf, known)
    portfolio = portfolio_section(store, body.mode, body.asOf, known)
    end = stamp(datetime.now(timezone.utc))
    value = {"format": 1, "mode": body.mode, "asOf": body.asOf.isoformat(), "knownAt": stamp(known),
             "capturedAt": end, "market": jsonable_encoder(market), "portfolio": jsonable_encoder(portfolio)}
    raw = canonical(value)
    ref = hashlib.sha256(raw).hexdigest()
    packed = zlib.compress(raw, level=3)
    with store._write() as conn:
        if existing := duplicate(conn, key, fingerprint):
            return existing
        if conn.scalar(select(snapshots.c.id).where(snapshots.c.id == ref)) is None:
            conn.execute(insert(snapshots).values(id=ref, mode=body.mode, trade_date=value["asOf"],
                         known_at=value["knownAt"], captured_at=end, payload=packed))
        if key:
            conn.execute(insert(capture_requests).values(request_key=key, request_hash=fingerprint, snapshot=ref))
    return {"id": ref, **value}


@router.post("/api/cockpit/snapshots")
def save_snapshot(body: Capture, request: Request,
                  idempotency_key: str | None = Header(None, min_length=1, max_length=160)):
    return capture(request.app.state.store, body, idempotency_key)


@router.get("/api/cockpit/snapshots")
def list_snapshots(request: Request, mode: Mode, asOf: date | None = None, offset: int = Query(0, ge=0),
                   limit: int = Query(20, ge=1, le=50)):
    s = snapshots.c
    query = select(s.id, s.mode, s.trade_date.label("asOf"), s.known_at.label("knownAt"),
                   s.captured_at.label("capturedAt")).where(s.mode == mode)
    if asOf:
        query = query.where(s.trade_date == asOf.isoformat())
    with request.app.state.store.db.connect() as conn:
        rows = conn.execute(query.order_by(s.captured_at.desc(), s.id.desc()).offset(offset).limit(limit+1)).mappings().all()
    return {"snapshots": [dict(row) for row in rows[:limit]], "nextOffset": offset+limit if len(rows)>limit else None}


@router.get("/api/cockpit/snapshots/{ref}")
def get_snapshot(ref: SnapshotId, request: Request):
    return read_captured(request.app.state.store, ref)


def bind_snapshot(conn, run_id, data):
    ref = data["cockpitSnapshotId"]
    row = conn.execute(select(snapshots.c.mode, snapshots.c.trade_date).where(snapshots.c.id == ref)).first()
    if row is None:
        raise HTTPException(404, "指定的驾驶舱快照不存在。")
    if (row.mode, row.trade_date) != (data["mode"], data["date"]):
        raise HTTPException(422, "驾驶舱快照须与研究日期和账户来源一致。")
    conn.execute(insert(run_context).values(task=run_id, snapshot=ref))


def run_reference(store, sid, rid):
    with store.db.connect() as conn:
        job = store._session_run(conn, sid, rid)
        ref = conn.scalar(select(run_context.c.snapshot).where(run_context.c.task == rid))
    return {"sessionId": sid, "runId": rid, "asOf": job["input"].get("date"), "mode": job["input"].get("mode"),
            "snapshotId": ref, "coverage": "captured" if ref else "unrecorded"}


@router.get("/api/research/sessions/{sid}/runs/{rid}/cockpit")
def run_snapshot(sid: str, rid: str, request: Request):
    return run_reference(request.app.state.store, sid, rid)


def evidence(store, ref):
    value = read_captured(store, ref)
    market, account = value["market"], value["portfolio"]["account"]

    def fields(record, keys):
        return {k: record[k] for k in keys if k in record}

    return {**fields(value, ("id", "asOf", "mode", "knownAt", "capturedAt")),
            "market": {**fields(market, ("source", "dataVersion", "availableAt", "basis", "closeReceipts")),
                       "indices": [fields(r, ("symbol","name","close","changePct","asOf","status"))
                                   for r in market["indices"]],
                       "venues": [fields(r, ("venue","basis","listed","quoted","suspended","missing","up","down",
                                             "flat","unknownDirection","upLimit","downLimit","amountYuan",
                                             "volumeHands","coveragePct","calendarStatus","closeAvailableAt","closeCoverage",
                                             "previousDate","previousDateSource","previousQuoted","previousAmountYuan","previousVolumeHands",
                                             "previousComparable","comparisonReason"))
                                  for r in market["venues"]]},
            "account": fields(account, ("currency","cash","totalAssets","marketValue","positionPct","unrealized",
                                         "realized","pnl","openingKnown"))}


@router.get("/api/research/sessions/{sid}/archive/{anchor}/cockpit")
def scoped_evidence(sid: str, anchor: str, asOf: date, request: Request):
    store = request.app.state.store
    context = run_reference(store, sid, anchor)
    if context["asOf"] != asOf.isoformat():
        raise HTTPException(422, "驾驶舱观察只适用于该轮冻结的研究日。")
    ref = context["snapshotId"]
    return {"sessionId": sid, "asOf": context["asOf"], "coverage": context["coverage"],
            "observation": evidence(store, ref) if ref else None}
