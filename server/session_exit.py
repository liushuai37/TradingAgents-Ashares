"""Operator settings and supervised run proposals for evidence-backed exit monitoring."""

from datetime import date, datetime
from typing import Annotated

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import ValidationError

from .exit_sources import sources, verified_source
from .portfolio import Mode
from .position_exit import ExitInput, Hash, read_exit, set_exit
from .position_risk import Strategy, Symbol, _boundary, _instant
from .research_search import Lease, original_run_boundary
from .session_archive import Offset, PageSize
from .session_risk import Strategy as DraftStrategy

router = APIRouter(prefix="/api/research")
portfolio_path = "/portfolio/exit-condition"
run_path = "/sessions/{sid}/archive/{rid}/exit-condition"


@router.get(portfolio_path)
def current_exit(
    request: Request,
    mode: Mode,
    symbol: Symbol,
    strategy: Strategy,
    asOf: date | None = None,
    knownAt: datetime | None = None,
    offset: Offset = 0,
    limit: int = Query(20, ge=1, le=100),
):
    with request.app.state.store.db.connect() as conn:
        return read_exit(
            conn, mode, symbol, strategy, as_of=asOf, known_at=knownAt, offset=offset, limit=limit
        )


def source_page(conn, view, instance, offset, limit):
    if (
        not view.get("sessionId")
        or not view["cycleId"]
        or not any(c["instanceId"] == instance for c in view["choices"])
    ):
        return {"items": [], "nextOffset": None}
    return sources(
        conn,
        view["mode"],
        view["symbol"],
        instance,
        date.fromisoformat(view["asOf"]),
        _instant(view["knownAt"]),
        sid=view["sessionId"],
        offset=offset,
        limit=limit,
    )


@router.get(portfolio_path + "/sources")
def report_sources(
    request: Request,
    mode: Mode,
    symbol: Symbol,
    strategy: Strategy,
    instanceId: Hash,
    asOf: date | None = None,
    knownAt: datetime | None = None,
    offset: Offset = 0,
    limit: PageSize = 20,
):
    with request.app.state.store.db.connect() as conn:
        view = read_exit(conn, mode, symbol, strategy, as_of=asOf, known_at=knownAt, limit=1)
        return source_page(conn, view, instanceId, offset, limit)


def with_citation(body, source):
    return body.model_copy(update={"sourceEvidenceId": source["evidenceId"]}) if source else body


@router.put(portfolio_path)
def change_exit(
    request: Request,
    mode: Mode,
    symbol: Symbol,
    strategy: Strategy,
    body: ExitInput,
    key: Annotated[str, Header(alias="Idempotency-Key", min_length=1, max_length=160)],
    decision: Annotated[str, Header(alias="X-Research-Decision")],
):
    if decision != "user" or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "请在本机持仓页核对并确认退出条件。")
    with request.app.state.store._write() as conn:
        day, at = _boundary(None, None)
        source = verified_source(conn, mode, symbol, body, day, at)
        return set_exit(
            conn, mode, symbol, strategy, with_citation(body, source), key, source=source
        )


def frozen_exit(conn, store, sid, rid, strategy, day=None, offset=0, limit=10):
    root, known = original_run_boundary(conn, store, sid, rid)
    data = root["input"]
    cutoff = date.fromisoformat(data["date"])
    if data.get("automaticEventId") or data["symbol"] == "A股市场":
        raise HTTPException(403, "持仓退出条件仅供受托的人工个股研究查询。")
    if day and day > cutoff:
        raise HTTPException(422, "退出条件的观察日不能晚于本轮研究日期。")
    view = read_exit(
        conn,
        data["mode"],
        data["symbol"],
        strategy,
        session_id=sid,
        as_of=day or cutoff,
        known_at=known,
        offset=offset,
        limit=limit,
    )
    if not view.get("cycleId"):
        view["choices"] = []
    if view.get("sessionId") not in (None, sid):
        raise HTTPException(409, "持仓的会话归属无法核实。")
    return {**view, "sessionId": sid, "anchorRunId": rid}


def lease_view(conn, store, sid, rid, lease, strategy, day, offset=0, limit=10):
    if conn.scalar(store._owner(conn, rid, lease)) != "running":
        raise HTTPException(403, "只接受当前正在运行的研究轮租约。")
    return frozen_exit(conn, store, sid, rid, strategy, day, offset, limit)


@router.get(run_path)
def run_exit(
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
        return lease_view(conn, store, sid, rid, lease, strategy, asOf, offset, limit)


@router.get(run_path + "/sources")
def run_sources(
    request: Request,
    sid: str,
    rid: str,
    strategy: Strategy,
    asOf: date,
    instanceId: Hash,
    lease: Lease,
    offset: Offset = 0,
    limit: PageSize = 10,
):
    store = request.app.state.store
    with store.db.connect() as conn:
        view = lease_view(conn, store, sid, rid, lease, strategy, asOf, limit=1)
        return {
            **{
                k: view[k]
                for k in (
                    "mode",
                    "symbol",
                    "strategy",
                    "sessionId",
                    "anchorRunId",
                    "asOf",
                    "knownAt",
                    "cycleId",
                )
            },
            "instanceId": instanceId,
            **source_page(conn, view, instanceId, offset, limit),
        }


class ExitDraft(ExitInput):
    strategy: DraftStrategy


def exit_payload(conn, store, job, supplied):
    try:
        draft = ExitDraft.model_validate(supplied)
    except ValidationError as exc:
        raise HTTPException(422, "请核对策略、框架、退出条件、来源和原规则版本。") from exc
    sid = job["sessionId"]
    view = frozen_exit(conn, store, sid, job["id"], draft.strategy, limit=1)
    if (
        not view["cycleId"]
        or not view["positionVerified"]
        or view["revision"] != draft.expectedRevision
    ):
        raise HTTPException(409, "本轮未取得该策略的有效持仓周期与退出条件版本。")
    if draft.instanceId and not any(
        c["instanceId"] == draft.instanceId and draft.condition in c["conditions"]
        for c in view["choices"]
    ):
        raise HTTPException(422, "本轮持仓可用实例中没有所选条件。")
    source = verified_source(
        conn,
        view["mode"],
        view["symbol"],
        draft,
        date.fromisoformat(view["asOf"]),
        _instant(view["knownAt"]),
        sid=sid,
    )
    return {
        **with_citation(draft, source).model_dump(mode="json"),
        **{k: view[k] for k in ("mode", "symbol", "asOf", "cycleId")},
        "source": source,
    }


def check_latest(conn, sid, data):
    current = read_exit(
        conn, data["mode"], data["symbol"], data["strategy"], session_id=sid, limit=1
    )
    if (
        not current["positionVerified"]
        or not current["quantity"]
        or current["cycleId"] != data["cycleId"]
        or current["revision"] != data["expectedRevision"]
        or data["instanceId"]
        and not any(c["instanceId"] == data["instanceId"] for c in current["choices"])
    ):
        raise HTTPException(409, "持仓、可用框架或退出条件版本已变更，请重新核对。")


def apply_exit(conn, row, key):
    data = row["payload"]
    change = ExitInput.model_validate({k: data[k] for k in ExitInput.model_fields})
    day, at = _boundary(None, None)
    source = verified_source(
        conn, data["mode"], data["symbol"], change, day, at, sid=row["session"]
    )
    if source != data["source"]:
        raise HTTPException(409, "该草稿引用的报告或证据已与冻结版本不符。")
    return set_exit(
        conn,
        data["mode"],
        data["symbol"],
        data["strategy"],
        change,
        key,
        expected_session_id=row["session"],
        source=source,
    )
