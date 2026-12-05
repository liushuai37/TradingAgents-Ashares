"""A research Run drafts ledger entries. Only a separate operator decision can book one."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
from typing import Literal, get_args
from uuid import uuid4

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import ValidationError
from sqlalchemy import JSON, Column, ForeignKey, String, Table, case, insert, select, update

from .portfolio import Fill, record_fill
from .portfolio_cash import CashMovement, record_movement
from .store import schema, session_archives

router = APIRouter(prefix="/api/research/sessions")
Operation = Literal["record_trade", "correct_trade", "record_cash_flow", "record_distribution", "set_stop_loss", "set_take_profit", "set_dynamic_exit"]
CycleOperation = Literal["record_decision", "record_review", "close_research_cycle"]
Status = Literal["pending", "confirmed", "rejected", "expired"]
proposals = Table("research_ledger_proposals", schema,
    Column("id", String(36), primary_key=True),
    Column("session", String(36), ForeignKey("research_sessions.id"), nullable=False, index=True),
    Column("run", String(36), ForeignKey("research_tasks.id"), nullable=False),
    Column("fingerprint", String(64), nullable=False, unique=True),
    Column("operation", String(20), nullable=False), Column("payload", JSON, nullable=False),
    Column("status", String(16), nullable=False), Column("requested_at", String(32), nullable=False),
    Column("expires_at", String(32), nullable=False), Column("decided_at", String(32)),
    Column("result_id", String(36)),
)


def stamp(instant):
    return instant.astimezone(timezone.utc).isoformat(timespec="microseconds")


def public(row, now):
    state = "expired" if row["status"] == "pending" and row["expires_at"] <= now else row["status"]
    return {"id": row["id"], "sessionId": row["session"], "runId": row["run"], "operation": row["operation"],
            "status": state, "payload": row["payload"], "requestedAt": row["requested_at"],
            "expiresAt": row["expires_at"], "decidedAt": row["decided_at"], "resultId": row["result_id"]}


def draft_payload(operation, supplied, job):
    if any(key in supplied for key in ("sessionId", "symbol", "mode", "taskId", "evidence")):
        raise HTTPException(422, "会话、证券和账户由运行时绑定。")
    context = job["input"]
    try:
        if operation == "record_trade":
            if "strategy" not in supplied:
                raise HTTPException(422, "请明确本笔成交归属的策略。")
            entry = Fill.model_validate({**supplied, "mode": context["mode"], "symbol": context["symbol"],
                                         "sessionId": job["sessionId"]})
            data = entry.model_dump(mode="json", exclude_none=True)
            data.update(price=format(entry.price.normalize(), "f"), fees=format(entry.fees.normalize(), "f"))
            if len(data["time"]) == 5:
                data["time"] += ":00"
            actual = datetime.fromisoformat(f'{data["date"]}T{data["time"]}+08:00')
            if actual > datetime.now(timezone.utc):
                raise HTTPException(422, "成交时间不能晚于当前时间。")
        else:
            entry = CashMovement.model_validate({**supplied, "mode": context["mode"]})
            if entry.kind != "opening" and not entry.amount:
                raise HTTPException(422, "转入或转出金额须大于零。")
            data = entry.model_dump(mode="json")
            data["amount"] = format(entry.amount, ".2f")
    except ValidationError as exc:
        raise HTTPException(422, "提案参数不满足该笔账务操作的要求。") from exc
    if data["date"] > context["date"]:
        raise HTTPException(422, "提案的业务日期不能晚于本轮观察日。")
    return data


@router.post("/{session_id}/archive/{anchor_id}/proposals/{operation}")
def propose(session_id: str, anchor_id: str, operation: Operation, supplied: dict, request: Request,
            lease: str = Header(alias="X-Research-Run-Lease", min_length=1, max_length=160)):
    if operation == "record_distribution":
        from .distribution_api import draft
        store = request.app.state.store
        return create_draft(store, session_id, anchor_id, operation, lease,
                            lambda conn, job: draft(conn, store, job, supplied))
    if operation == "correct_trade":
        from .trade_correction_api import active_version, correction_payload, trade_history
        store = request.app.state.store
        return create_draft(store, session_id, anchor_id, operation, lease,
                            lambda conn, job: correction_payload(conn, store, job, supplied),
                            validate_new=lambda conn, _sid, data: active_version(
                                trade_history(store, data["tradeId"], connection=conn), data["expectedRevision"]))
    if operation in ("set_stop_loss", "set_take_profit"):
        from .session_risk import check_current_position, risk_payload
        store = request.app.state.store
        return create_draft(store, session_id, anchor_id, operation, lease,
                            lambda conn, job: risk_payload(conn, store, job, operation, supplied),
                            validate_new=check_current_position)
    if operation == "set_dynamic_exit":
        from .session_exit import check_latest, exit_payload
        store = request.app.state.store
        return create_draft(store, session_id, anchor_id, operation, lease,
                            lambda conn, job: exit_payload(conn, store, job, supplied), validate_new=check_latest)
    return create_draft(request.app.state.store, session_id, anchor_id, operation, lease,
                        lambda _conn, job: draft_payload(operation, supplied, job))


def create_draft(store, session_id, anchor_id, operation, lease, prepare, *, validate_new=None):
    with store._write() as conn:
        job = store._task(conn, anchor_id)
        if not job or job["sessionId"] != session_id or conn.scalar(store._owner(conn, anchor_id, lease)) != "running":
            raise HTTPException(403, "仅当前会话正在执行的研究可提出草稿。")
        data = prepare(conn, job)
        # Retries of a logical turn return its original proposal even when that proposal was already decided.
        identity = [session_id, job["rootId"], operation, data]
        digest = hashlib.sha256(json.dumps(identity, ensure_ascii=False, sort_keys=True,
                                           separators=(",", ":")).encode()).hexdigest()
        row = conn.execute(select(proposals).where(proposals.c.fingerprint == digest)).mappings().first()
        now = datetime.now(timezone.utc)
        if not row:
            if validate_new:
                validate_new(conn, session_id, data)
            row = dict(id=str(uuid4()), session=session_id, run=anchor_id, operation=operation, payload=data,
                       fingerprint=digest, status="pending", requested_at=stamp(now), expires_at=stamp(now + timedelta(days=1)),
                       result_id=None, decided_at=None)
            conn.execute(insert(proposals).values(**row))
        return public(row, stamp(now))


@router.get("/{session_id}/proposals")
def list_proposals(session_id: str, request: Request, status: Status | None = None,
                   offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
    return proposal_page(request.app.state.store, session_id, get_args(Operation), status, offset, limit)


def proposal_page(store, session_id, operations, status, offset, limit):
    if store.session(session_id) is None:
        raise HTTPException(404, "研究会话不存在。")
    now = stamp(datetime.now(timezone.utc))
    query = select(proposals).where(proposals.c.session == session_id, proposals.c.operation.in_(operations))
    if status:
        expired = (proposals.c.status == "pending") & (proposals.c.expires_at <= now)
        query = query.where(case((expired, "expired"), else_=proposals.c.status) == status)
    with store.db.connect() as conn:
        rows = conn.execute(query.order_by(proposals.c.requested_at.desc(), proposals.c.id)
                            .offset(offset).limit(limit + 1)).mappings().all()
    return {"proposals": [public(r, now) for r in rows[:limit]],
            "nextOffset": offset + limit if len(rows) > limit else None}


@router.post("/{session_id}/proposals/{proposal_id}/{decision}")
def decide(session_id: str, proposal_id: str, decision: Literal["confirm", "reject"], request: Request,
           user_action: str = Header(alias="X-Research-Decision")):
    return decide_draft(request, session_id, proposal_id, decision, user_action, get_args(Operation), book_ledger)


def book_ledger(conn, store, row, key):
    if row["operation"] == "record_distribution":
        from .distribution_api import apply_proposal
        return apply_proposal(conn, store, row, key)
    if row["operation"] == "correct_trade":
        from .trade_correction_api import apply_proposal
        return apply_proposal(conn, store, row, key)
    if row["operation"] == "set_dynamic_exit":
        from .session_exit import apply_exit
        return apply_exit(conn, row, key)
    if row["operation"] in ("set_stop_loss", "set_take_profit"):
        from .session_risk import apply_risk
        return apply_risk(conn, row, key)
    if row["operation"] == "record_trade":
        return record_fill(store, key, Fill.model_validate(row["payload"]), connection=conn)
    return record_movement(store, key, CashMovement.model_validate(row["payload"]), connection=conn)


def decide_draft(request, session_id, proposal_id, decision, user_action, operations, apply):
    # Explicit browser requests from the local operator's console. The MCP transport has no decision operation.
    if user_action != "user" or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "请在会话页面核对并确认提案。")
    store = request.app.state.store
    with store._write() as conn:
        row = conn.execute(select(proposals).where(proposals.c.id == proposal_id, proposals.c.operation.in_(operations),
                                                   proposals.c.session == session_id)).mappings().first()
        if not row:
            raise HTTPException(404, "本会话中没有这条提案。")
        now = stamp(datetime.now(timezone.utc))
        view = public(row, now)
        target = "confirmed" if decision == "confirm" else "rejected"
        if view["status"] == target:
            return view
        if view["status"] != "pending":
            raise HTTPException(409, "提案已过期或已有其他处理结果。")
        result = None
        if decision == "confirm":
            if conn.scalar(select(session_archives.c.session_id).where(session_archives.c.session_id == session_id)):
                raise HTTPException(409, "已归档会话不能确认新的提案。")
            key = "session-proposal-" + proposal_id
            result = apply(conn, store, row, key)
        changes = dict(status=target, decided_at=now, result_id=result["id"] if result else None)
        conn.execute(update(proposals).where(proposals.c.id == proposal_id).values(**changes))
        return public({**row, **changes}, now)
