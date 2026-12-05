"""Run-scoped access to recorded decisions and operator-approved review proposals."""
from datetime import date, datetime, time, timedelta, timezone
from typing import Literal, get_args

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError
from sqlalchemy import and_, func, or_, select

from . import research_cycles as cycles
from .market_collection import SHANGHAI
from .session_archive import Offset, PageSize, visible_runs
from .session_portfolio_archive import knowledge_boundary
from .session_proposals import CycleOperation, Status, create_draft, decide_draft, proposal_page
from .store import tasks

router = APIRouter(prefix="/api/research/sessions")
OPERATIONS = {
    "record_decision": (cycles.DecisionInput, cycles.save_decision),
    "record_review": (cycles.ReviewInput, cycles.save_review),
    "close_research_cycle": (cycles.CloseInput, cycles.close_cycle),
}


def _known_records(sid, day, known):
    table = cycles.entries.c
    field = table.payload
    recorded = field["recordedAt"].as_string()
    effective = func.coalesce(field["asOf"].as_string(), field["researchAsOf"].as_string())
    # Entries with no business date (e.g. an old imported position decision)
    # first become observable on the Shanghai date on which they were recorded.
    next_midnight = datetime.combine(day + timedelta(days=1), time.min, SHANGHAI).astimezone(timezone.utc)
    def iso(value):
        return value.isoformat(timespec="microseconds").replace("+00:00", "Z")
    return and_(table.session_id == sid, recorded <= iso(known),
                or_(effective <= day.isoformat(), and_(effective.is_(None), recorded < iso(next_midnight))))


@router.get("/{sid}/archive/{anchor}/cycle")
def cycle_history(sid: str, anchor: str, asOf: date, request: Request, offset: Offset = 0, limit: PageSize = 5):
    store = request.app.state.store
    _, _, known = knowledge_boundary(store, sid, anchor, asOf)
    table = cycles.entries.c
    doc = table.payload
    query = (select(table.id, table.kind, doc["recordedAt"].as_string().label("recordedAt"),
                    doc["asOf"].as_string().label("asOf"), doc["researchAsOf"].as_string().label("researchAsOf"),
                    doc["action"].as_string().label("action"), doc["path"].as_string().label("path"),
                    func.substr(func.coalesce(doc["summary"].as_string(), doc["reason"].as_string()), 1, 500).label("note"))
             .where(_known_records(sid, asOf, known)).order_by(table.seq.desc()).offset(offset).limit(limit+1))
    with store.db.connect() as conn:
        rows = conn.execute(query).mappings().all()
    return {"sessionId":sid, "anchorRunId":anchor, "asOf":asOf, "knownAt":known,
            "records":[dict(row) for row in rows[:limit]], "nextOffset":offset+limit if len(rows)>limit else None}


def prepare_draft(store, conn, job, operation, supplied):
    try:
        body = OPERATIONS[operation][0].model_validate(supplied)
    except ValidationError as exc:
        raise HTTPException(422, "请提供完整的复盘提案参数。") from exc
    data = body.model_dump(mode="json", exclude_none=True)
    sid, rid = job["sessionId"], job["id"]
    boundary = job["input"]["date"]
    day = date.fromisoformat(data.get("asOf", boundary))
    _, prior = visible_runs(store, conn, sid, rid, day.isoformat())
    chosen = data.get("runId") or data.get("followupRunId")
    if chosen and chosen != rid and not conn.execute(prior.where(tasks.c.id == chosen)).first():
        raise HTTPException(404, "指定的研究轮次在当前观察日不可见。")
    if chosen == rid and day.isoformat() < boundary:
        raise HTTPException(422, "本轮研究晚于提案观察日。")
    ref = data.get("decisionId") or data.get("reviewId")
    if ref:
        created = conn.scalar(select(tasks.c.created_at).where(tasks.c.id == job["rootId"]))
        if not created:
            raise HTTPException(409, "原始研究缺少提交时间。")
        kind = "decision" if operation == "record_review" else "review"
        known = datetime.fromisoformat(created)
        if not conn.scalar(select(cycles.entries.c.id).where(_known_records(sid, day, known),
                            cycles.entries.c.id == ref, cycles.entries.c.kind == kind)):
            raise HTTPException(404, "指定的记录在本轮的会话和观察时点不可见。")
    return data


@router.post("/{sid}/archive/{anchor}/cycle/proposals/{operation}")
def draft(sid: str, anchor: str, operation: CycleOperation, supplied: dict, request: Request,
          lease: str = Header(alias="X-Research-Run-Lease", min_length=1, max_length=160)):
    store = request.app.state.store
    return create_draft(store, sid, anchor, operation, lease,
                        lambda conn, job: prepare_draft(store, conn, job, operation, supplied))


@router.get("/{sid}/cycle/proposals")
def pending(sid: str, request: Request, status: Status | None = None,
            offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
    store = request.app.state.store
    page = proposal_page(store, sid, get_args(CycleOperation), status, offset, limit)
    closures = [p for p in page["proposals"] if p["operation"] == "close_research_cycle" and p["status"] == "pending"]
    if closures:
        with store.db.connect() as conn:
            runs = {r["runId"]:r for r in cycles._runs(conn, sid) if r["reportAvailable"]}
            for item in closures:
                run = runs.get(item["runId"])
                if run:
                    item["runReview"] = {k: run[k] for k in ("runId","date","reportDigest")}
    return page


class Acknowledgement(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    acknowledgedRunId: str = Field(min_length=1, max_length=36)
    expectedReportDigest: str = Field(pattern="^[a-f0-9]{64}$")
    operatorNote: str = Field(min_length=1, max_length=2000)


@router.post("/{sid}/cycle/proposals/{proposal_id}/{decision}")
def decide(sid: str, proposal_id: str, decision: Literal["confirm","reject"], request: Request,
           acknowledgement: Acknowledgement | None = None,
           user_action: str = Header(alias="X-Research-Decision")):
    def apply(conn, store, row, key):
        schema, operation = OPERATIONS[row["operation"]]
        body = schema.model_validate(row["payload"])
        if row["operation"] == "close_research_cycle":
            if acknowledgement is None or acknowledgement.acknowledgedRunId != row["run"]:
                raise HTTPException(409, "请先阅读提出关闭的这轮报告，并填写复核说明。")
            return cycles.close_after_refresh(conn, sid, body, key, acknowledged_run=row["run"],
                    expected_digest=acknowledgement.expectedReportDigest, operator_note=acknowledgement.operatorNote)
        if acknowledgement:
            raise HTTPException(422, "本项提案无需补充关闭复核记录。")
        return operation(conn, sid, body, key)
    return decide_draft(request, sid, proposal_id, decision, user_action, get_args(CycleOperation), apply)
