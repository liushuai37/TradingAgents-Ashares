"""Broker credits booked by the operator, or proposed by a stock research session."""

from datetime import date, datetime
from typing import Annotated

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import AwareDatetime, Field, ValidationError

from .market_collection import SHANGHAI
from .portfolio import Mode, check_day
from .portfolio_distributions import (
    DistributionInput,
    list_distributions,
    preview_distribution,
    record_distribution,
)
from .research_search import original_run_boundary
from .session_archive import Offset, PageSize
from .session_portfolio_archive import knowledge_boundary

router = APIRouter(prefix="/api/research")
BOOK = "/portfolio/distributions"


class ConfirmDistribution(DistributionInput):
    expectedAllocations: list[dict] = Field(min_length=1)


@router.post(BOOK + "/preview")
def preview(data: DistributionInput, request: Request):
    return preview_distribution(request.app.state.store, data)


@router.post(BOOK, status_code=201)
def submit(
    data: ConfirmDistribution,
    request: Request,
    idempotency_key: str = Header(min_length=1, max_length=160),
):
    entry = DistributionInput.model_validate(data.model_dump(exclude={"expectedAllocations"}))
    return record_distribution(
        request.app.state.store,
        idempotency_key,
        entry,
        expected_allocations=data.expectedAllocations,
    )


def page(store, mode, day, known, symbol, offset, limit):
    result = list_distributions(
        store, mode, day, known_at=known, symbol=symbol, offset=offset, limit=limit
    )
    return {
        "items": result["rows"],
        "total": result["total"],
        "limit": limit,
        "offset": offset,
        "nextOffset": offset + limit if offset + limit < result["total"] else None,
    }


def run_receipt(row):
    return {
        **row,
        "allocations": [
            {k: a[k] for k in ("strategy", "recordShares", "cashAmount", "bonusShares")}
            for a in row["allocations"]
        ],
    }


@router.get(BOOK)
def history(
    request: Request,
    mode: Mode,
    asOf: date | None = None,
    knownAt: AwareDatetime | None = None,
    symbol: Annotated[str | None, Query(pattern=r"^[0-9]{6}\.(SH|SZ|BJ)$")] = None,
    offset: Offset = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 20,
):
    now = datetime.now(SHANGHAI)
    day = asOf or (knownAt or now).astimezone(SHANGHAI).date()
    check_day(day)
    if knownAt and (knownAt > now or day > knownAt.astimezone(SHANGHAI).date()):
        raise HTTPException(422, "请选择不晚于当前时间且包含观察日的知识时点。")
    return page(request.app.state.store, mode, day, knownAt, symbol, offset, limit)


@router.get("/sessions/{session_id}/archive/{anchor_id}/distributions")
def archived(
    request: Request,
    session_id: str,
    anchor_id: str,
    asOf: date,
    offset: Offset = 0,
    limit: PageSize = 5,
):
    store = request.app.state.store
    mode, symbol, known = knowledge_boundary(store, session_id, anchor_id, asOf)
    if symbol == "A股市场":
        raise HTTPException(422, "分红送转明细按研究证券查询。")
    result = page(store, mode, asOf, known, symbol, offset, limit)
    # The Run may compare allocations across strategies without opening another strategy's sessions.
    return {
        **result,
        "items": [run_receipt(row) for row in result["items"]],
        "sessionId": session_id,
        "anchorRunId": anchor_id,
        "mode": mode,
        "symbol": symbol,
        "asOf": asOf,
        "knownAt": known,
        "scope": "stock",
    }


def draft(conn, store, job, supplied):
    root, known = original_run_boundary(conn, store, job["sessionId"], job["id"])
    context = root["input"]
    if context.get("automaticEventId") or context["symbol"] == "A股市场":
        raise HTTPException(403, "分红送转录入提案仅限本人发起的个股研究。")
    if supplied.keys() != DistributionInput.model_fields.keys() - {"mode", "symbol"}:
        raise HTTPException(
            422, "请按券商到账记录提供登记日、到账日、实收现金、实收股数和流水凭据。"
        )
    try:
        entry = DistributionInput.model_validate(
            {**supplied, "mode": context["mode"], "symbol": context["symbol"]}
        )
    except ValidationError as exc:
        raise HTTPException(422, "分红送转提案的字段不符合要求。") from exc
    if (
        entry.creditDate.isoformat() > context["date"]
        or entry.creditDate > known.astimezone(SHANGHAI).date()
    ):
        raise HTTPException(422, "到账日超出本轮研究观察范围。")
    return preview_distribution(store, entry, connection=conn, known_at=known)


def apply_proposal(conn, store, row, key):
    payload = row["payload"]
    entry = DistributionInput.model_validate(
        {k: payload[k] for k in DistributionInput.model_fields}
    )
    return record_distribution(
        store, key, entry, connection=conn, expected_allocations=payload["allocations"]
    )


@router.post("/sessions/{session_id}/archive/{anchor_id}/distributions/preview")
def preview_for_run(
    request: Request,
    session_id: str,
    anchor_id: str,
    supplied: dict,
    lease: str = Header(alias="X-Research-Run-Lease", min_length=1, max_length=160),
):
    store = request.app.state.store
    with store.db.connect() as conn:
        job = store._session_run(conn, session_id, anchor_id)
        if conn.scalar(store._owner(conn, anchor_id, lease)) != "running":
            raise HTTPException(403, "仅当前正在执行的研究可预览分红送转。")
        data = draft(conn, store, job, supplied)
        return {"sessionId": session_id, "anchorRunId": anchor_id, "preview": run_receipt(data)}
