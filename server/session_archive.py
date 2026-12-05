"""Point-in-time reads shared by the console and its session-scoped MCP worker."""
from datetime import date
import json
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request
from sqlalchemy import func, select

from .store import session_runs, tasks

router = APIRouter(prefix="/api/research/sessions/{session_id}/archive/{anchor_id}")
PageSize = Annotated[int, Query(ge=1, le=20)]
Offset = Annotated[int, Query(ge=0)]
CHUNK_CHARS = 512


def evidence_bundle(store, run_id):
    result = {"series": store.evidence(run_id)}
    for name, read in (("tables", store.tables), ("comparisons", store.comparisons),
                       ("markets", store.markets), ("extensions", store.extensions)):
        if items := read(run_id):
            result[name] = items
    return result


def visible_runs(store, conn, session_id, anchor_id, day):
    anchor = store._task(conn, anchor_id)
    if not anchor or anchor["sessionId"] != session_id or not anchor["input"].get("date"):
        raise HTTPException(404, "找不到此会话的研究轮次")
    if day > anchor["input"]["date"]:
        raise HTTPException(422, "观察日不能晚于本轮研究日期")
    boundary = anchor["runNumber"]
    if anchor["retryOf"]:
        original = store._task(conn, anchor["rootId"])
        if not original or original["sessionId"] != session_id:
            raise HTTPException(404, "找不到原始研究轮次")
        boundary = original["runNumber"]
    query = store.summaries().where(session_runs.c.session_id == session_id,
                                    session_runs.c.number < boundary,
                                    tasks.c.input["date"].as_string() <= day)
    return anchor, query


@router.get("")
def archive_overview(request: Request, session_id: str, anchor_id: str, asOf: date):
    store = request.app.state.store
    with store.db.connect() as conn:
        anchor, query = visible_runs(store, conn, session_id, anchor_id, asOf.isoformat())
        count = conn.scalar(select(func.count()).select_from(query.subquery()))
    return {"sessionId": session_id, "asOf": asOf, "symbol": anchor["input"]["symbol"], "runCount": count}


@router.get("/history")
def archive_history(request: Request, session_id: str, anchor_id: str, asOf: date,
                    offset: Offset = 0, limit: PageSize = 10):
    store = request.app.state.store
    with store.db.connect() as conn:
        _, query = visible_runs(store, conn, session_id, anchor_id, asOf.isoformat())
        rows = conn.execute(query.order_by(session_runs.c.number.desc()).offset(offset).limit(limit + 1)).mappings().all()
    return {"sessionId": session_id, "asOf": asOf, "nextOffset": offset + limit if len(rows) > limit else None,
            "runs": [{"runId": r["id"], "date": r["input"]["date"], "question": r["input"].get("question", "")[:512],
                      "status": r["status"]} for r in rows[:limit]]}


def archive_document(store, session_id, anchor_id, as_of, run_id, kind, offset, limit):
    with store.db.connect() as conn:
        _, query = visible_runs(store, conn, session_id, anchor_id, as_of)
        run = conn.execute(query.where(tasks.c.id == run_id)).mappings().first()
        if not run:
            raise HTTPException(404, "指定轮次在本次研究时点不可见")
    if kind == "report" and run["status"] != "succeeded":
        raise HTTPException(409, "该轮次没有已完成的报告")
    document = store.report(run_id) if kind == "report" else evidence_bundle(store, run_id)
    raw = json.dumps(document, ensure_ascii=False, separators=(",", ":"))
    start = offset * CHUNK_CHARS
    end = min(len(raw), start + limit * CHUNK_CHARS)
    return {"sessionId": session_id, "runId": run_id, "date": run["input"]["date"], "asOf": as_of,
            "items": [raw[i:i + CHUNK_CHARS] for i in range(start, end, CHUNK_CHARS)],
            "nextOffset": offset + limit if end < len(raw) else None}


@router.get("/runs/{run_id}/report")
def archive_report(request: Request, session_id: str, anchor_id: str, asOf: date, run_id: str,
                   offset: Offset = 0, limit: PageSize = 10):
    return archive_document(request.app.state.store, session_id, anchor_id, asOf.isoformat(), run_id, "report", offset, limit)


@router.get("/runs/{run_id}/evidence")
def archive_evidence(request: Request, session_id: str, anchor_id: str, asOf: date, run_id: str,
                     offset: Offset = 0, limit: PageSize = 10):
    return archive_document(request.app.state.store, session_id, anchor_id, asOf.isoformat(), run_id, "evidence", offset, limit)
