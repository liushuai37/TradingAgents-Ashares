"""Read retained annual audit disclosures at the operator's or research run's knowledge boundary."""

from datetime import date

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import AwareDatetime

from .portfolio import Mode
from .position_disclosures import read_disclosures
from .position_risk import Strategy, Symbol
from .research_search import Lease, original_run_boundary
from .session_archive import Offset, PageSize

router = APIRouter(prefix="/api/research")


@router.get("/portfolio/disclosures")
def portfolio_disclosures(
    request: Request,
    mode: Mode,
    symbol: Symbol,
    strategy: Strategy,
    asOf: date | None = None,
    knownAt: AwareDatetime | None = None,
    offset: Offset = 0,
    limit: int = Query(20, ge=1, le=100),
):
    with request.app.state.store.db.connect() as conn:
        return read_disclosures(
            conn, mode, symbol, strategy, as_of=asOf, known_at=knownAt, offset=offset, limit=limit
        )


@router.get("/sessions/{sid}/archive/{rid}/disclosures")
def session_disclosures(
    request: Request,
    sid: str,
    rid: str,
    strategy: Strategy,
    asOf: date,
    lease: Lease,
    offset: Offset = 0,
    limit: PageSize = 10,
):
    store = request.app.state.store
    with store.db.connect() as conn:
        if conn.scalar(store._owner(conn, rid, lease)) != "running":
            raise HTTPException(403, "只接受当前研究轮正在运行的租约。")
        root, known = original_run_boundary(conn, store, sid, rid)
        data = root["input"]
        if data.get("automaticEventId") or data["symbol"] == "A股市场":
            raise HTTPException(403, "持仓披露查询仅供受托的人工个股研究使用。")
        if asOf > date.fromisoformat(data["date"]) or set(request.query_params) - {
            "strategy",
            "asOf",
            "offset",
            "limit",
        }:
            raise HTTPException(422, "请按本轮研究日期和授权的账户、证券查询。")
        view = read_disclosures(
            conn,
            data["mode"],
            data["symbol"],
            strategy,
            as_of=asOf,
            known_at=known,
            session_id=sid,
            offset=offset,
            limit=limit,
        )
        if (view.get("cycleId") and view.get("sessionId") != sid) or any(
            item["sessionId"] != sid
            or not view.get("cycleId")
            or item["cycleId"] != view["cycleId"]
            for item in view["records"]
        ):
            raise HTTPException(409, "未能核实披露记录所属的会话持仓。")
        return {**view, "sessionId": sid, "anchorRunId": rid}
