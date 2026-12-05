"""Operator and Run-scoped entry points for the same append-only correction ledger."""
from datetime import datetime

from fastapi import APIRouter, Header, HTTPException, Request
from pydantic import AwareDatetime, ValidationError
from sqlalchemy import select

from .portfolio import fill_data
from .portfolio_corrections import CorrectTrade, correct_trade, trade_history
from .portfolio_sessions import trade_links
from .research_search import original_run_boundary

router = APIRouter(prefix="/api/research/portfolio/trades")


@router.get("/{trade_id}/corrections")
def history(trade_id: str, request: Request, knownAt: AwareDatetime | None = None):
    return trade_history(request.app.state.store, trade_id, known_at=knownAt)


@router.post("/{trade_id}/corrections", status_code=201)
def submit(trade_id: str, data: CorrectTrade, request: Request,
           idempotency_key: str = Header(min_length=1, max_length=160)):
    return correct_trade(request.app.state.store, trade_id, idempotency_key, data)


def check_owner(conn, sid, trade_id):
    owner = conn.scalar(select(trade_links.c.session_id).where(trade_links.c.trade == trade_id))
    if owner != sid:
        raise HTTPException(404, "该会话中没有这笔成交。")


def active_version(history, expected):
    current = history["corrections"][-1]["replacement"] if history["corrections"] else history["original"]
    if history["revision"] != expected or current is None:
        raise HTTPException(409, "成交版本已变更或该笔记录已作废，请重新核对。")
    return current


def correction_payload(conn, store, job, supplied):
    root, known = original_run_boundary(conn, store, job["sessionId"], job["id"])
    scope = root["input"]
    if scope.get("automaticEventId") or scope["symbol"] == "A股市场":
        raise HTTPException(403, "成交更正提案仅限本人发起的个股研究。")
    if (supplied.keys() != {"tradeId", "expectedRevision", "reason", "replacement"}
            or not isinstance(supplied["tradeId"], str) or not 0 < len(supplied["tradeId"]) <= 36):
        raise HTTPException(422, "请提供成交编号、原版本、更正理由和更正后的交割单明细，作废时明细传 null。")
    trade_id = supplied["tradeId"]
    check_owner(conn, job["sessionId"], trade_id)
    archived = trade_history(store, trade_id, known_at=known, connection=conn)
    previous = active_version(archived, supplied["expectedRevision"])
    if ((previous["mode"], previous["symbol"]) != (scope["mode"], scope["symbol"])
            or previous["date"] > scope["date"] or datetime.fromisoformat(previous["actualAt"]) > known):
        raise HTTPException(404, "本轮观察时点没有这笔成交。")
    replacement = supplied["replacement"]
    if replacement is not None:
        required = {"date", "time", "side", "quantity", "price", "fees"}
        if (not isinstance(replacement, dict) or not required <= replacement.keys()
                or replacement.keys() - required - {"judgment"}):
            raise HTTPException(422, "请按交割单填写日期、时间、方向、股数、价格及费用。")
        # A conversation cannot rebind a fill or silently drop its original research evidence.
        retained = ("mode", "symbol", "strategy", "sessionId", "taskId", "evidence", "judgment")
        replacement = {**{k: previous[k] for k in retained if k in previous}, **replacement}
    try:
        data = CorrectTrade.model_validate({"expectedRevision": supplied["expectedRevision"],
                                            "reason": supplied["reason"], "replacement": replacement})
    except ValidationError as exc:
        raise HTTPException(422, "更正参数不符合成交记录要求。") from exc
    values = data.model_dump(mode="json")
    if data.replacement:
        actual = datetime.fromisoformat(f"{data.replacement.date}T{data.replacement.time}+08:00")
        if data.replacement.date.isoformat() > scope["date"] or actual > known:
            raise HTTPException(422, "更正后的实际成交时间超出本轮观察范围。")
        values["replacement"] = fill_data(data.replacement)
    return {**values, "tradeId": trade_id, "previous": previous,
            "mode": scope["mode"], "symbol": scope["symbol"], "strategy": previous["strategy"]}


def apply_proposal(conn, store, row, key):
    payload = row["payload"]
    data = CorrectTrade.model_validate({k: payload[k] for k in CorrectTrade.model_fields})
    check_owner(conn, row["session"], payload["tradeId"])
    receipt = correct_trade(store, payload["tradeId"], key, data, connection=conn)
    return {"id": receipt["tradeId"]}
