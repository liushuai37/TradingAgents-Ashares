"""Run-scoped reads and human-confirmed changes to the owning strategy's current holding."""

from datetime import date
from typing import Annotated

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from .position_risk import Price, RiskInput, read_risk, set_risk
from .research_search import original_run_boundary
from .session_archive import Offset, PageSize

router = APIRouter(prefix="/api/research/sessions/{sid}/archive/{rid}")
Strategy = Annotated[str, Field(min_length=1, max_length=80, pattern=r"^[^\x00-\x1f\x7f]+$")]
Revision = Annotated[str, Field(pattern=r"^[a-f0-9]{64}$")]


class RiskDraft(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    strategy: Strategy
    price: Price | None
    expectedRevision: Revision
    reason: str = Field(min_length=1, max_length=1000)


def frozen_position(conn, store, sid, rid, strategy, day=None, offset=0, limit=10):
    root, known = original_run_boundary(conn, store, sid, rid)
    data = root["input"]
    cutoff = date.fromisoformat(data["date"])
    day = day or cutoff
    if day > cutoff or data["symbol"] == "A股市场":
        raise HTTPException(422, "请在本轮个股研究日期范围内查询策略持仓。")
    view = read_risk(
        conn,
        data["mode"],
        data["symbol"],
        strategy,
        as_of=day,
        known_at=known,
        session_id=sid,
        offset=offset,
        limit=limit,
    )
    if view.get("cycleId") and view.get("sessionId") != sid:
        raise HTTPException(409, "未找到可核实的会话持仓。")
    return {**view, "sessionId": sid, "anchorRunId": rid}


@router.get("/position-risk")
def get_position_risk(
    sid: str,
    rid: str,
    strategy: Annotated[str, Query(min_length=1, max_length=80)],
    asOf: date,
    request: Request,
    offset: Offset = 0,
    limit: PageSize = 10,
    lease: str = Header(alias="X-Research-Run-Lease", min_length=1, max_length=160),
):
    store = request.app.state.store
    with store.db.connect() as conn:
        if conn.scalar(store._owner(conn, rid, lease)) != "running":
            raise HTTPException(403, "只接受当前正在运行的研究轮租约。")
        return frozen_position(conn, store, sid, rid, strategy, asOf, offset, limit)


def risk_payload(conn, store, job, operation, supplied):
    try:
        draft = RiskDraft.model_validate(supplied)
    except ValidationError as exc:
        raise HTTPException(
            422, "请提供策略、原规则版本、未复权阈值或清除指示，以及本次调整理由。"
        ) from exc
    if job["input"].get("automaticEventId"):
        raise HTTPException(403, "自动信号研究只读取触发时的证据。")
    view = frozen_position(conn, store, job["sessionId"], job["id"], draft.strategy, limit=1)
    if (
        not view["positionVerified"]
        or not view.get("cycleId")
        or not view.get("quantity")
        or view.get("revision") != draft.expectedRevision
    ):
        raise HTTPException(409, "本轮未取得该策略的持仓与匹配的规则版本。")
    existing = view.get("rule") or {}
    leg = "stopLoss" if operation == "set_stop_loss" else "takeProfit"
    thresholds = {k: existing.get(k) for k in ("stopLoss", "takeProfit")}
    thresholds[leg] = draft.price
    try:
        change = RiskInput.model_validate(
            {**thresholds, "expectedRevision": draft.expectedRevision, "reason": draft.reason}
        )
    except ValidationError as exc:
        raise HTTPException(422, "请核对止盈止损价格范围及两条阈值的先后关系。") from exc
    return {
        **change.model_dump(mode="json"),
        "mode": view["mode"],
        "symbol": view["symbol"],
        "strategy": draft.strategy,
        "asOf": view["asOf"],
        "cycleId": view["cycleId"],
        "previousPrice": existing.get(leg),
        "price": getattr(change, leg),
    }


def check_current_position(conn, sid, data):
    current = read_risk(
        conn, data["mode"], data["symbol"], data["strategy"], session_id=sid, limit=1
    )
    if (
        not current["positionVerified"]
        or current.get("cycleId") != data["cycleId"]
        or current.get("revision") != data["expectedRevision"]
        or not current.get("quantity")
    ):
        raise HTTPException(409, "当前持仓或规则已变更，请在新的研究轮次重新读取。")


def apply_risk(conn, row, key):
    data = row["payload"]
    change = RiskInput.model_validate(
        {k: data[k] for k in ("stopLoss", "takeProfit", "expectedRevision", "reason")}
    )
    return set_risk(
        conn,
        data["mode"],
        data["symbol"],
        data["strategy"],
        change,
        key,
        expected_session_id=row["session"],
    )
