"""Session-scoped reads of frozen method text and operator decisions on proposed edits."""
from datetime import date, datetime, timezone
import hashlib
import json
from typing import Annotated, Literal
from uuid import uuid4

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import Column, ForeignKey, String, Table, Text, insert, select, update

from . import research_materials
from .session_archive import visible_runs
from .store import schema, session_archives, tasks

router = APIRouter(prefix="/api/research")
MaterialId = Annotated[str, Field(pattern=r"^[a-z][a-z0-9._-]{0,127}$")]
proposals = Table("research_material_edit_proposals", schema,
    Column("id", String(36), primary_key=True),
    Column("session", ForeignKey("research_sessions.id"), nullable=False),
    Column("task", ForeignKey("research_tasks.id"), nullable=False),
    Column("fingerprint", String(64), nullable=False, unique=True),
    Column("material", String(160), nullable=False), Column("base", String(64), nullable=False),
    Column("content", Text, nullable=False), Column("reason", String(800), nullable=False),
    Column("requested_at", String(32), nullable=False), Column("status", String(12), nullable=False, index=True),
    Column("decided_at", String(32)), Column("result_version", String(64)))


class EditProposal(BaseModel):
    model_config = ConfigDict(extra="forbid")
    materialId: MaterialId
    baseVersion: str = Field(pattern=r"^[0-9a-f]{64}$")
    content: str = Field(min_length=1, max_length=32768)
    reason: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=800)]

def public(row, *, content=False):
    value = {"id": row.id, "sessionId": row.session, "runId": row.task, "materialId": row.material,
             "baseVersion": row.base, "reason": row.reason, "requestedAt": row.requested_at, "status": row.status,
             "decidedAt": row.decided_at, "resultVersion": row.result_version}
    if content:
        value["content"] = row.content
    return value


def now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


@router.get("/sessions/{sid}/archive/{anchor}/materials")
def frozen_text(sid: str, anchor: str, asOf: date, request: Request, runId: str | None = None,
                materialId: MaterialId | None = None, offset: int = Query(0, ge=0), limit: int = Query(16, ge=1, le=20)):
    store = request.app.state.store
    rid = runId or anchor
    with store.db.connect() as conn:
        current, visible = visible_runs(store, conn, sid, anchor, asOf.isoformat())
        target = current if rid == anchor else conn.execute(visible.where(tasks.c.id == rid)).mappings().first()
        if not target or target["input"]["date"] > asOf.isoformat():
            raise HTTPException(404, "这轮资料在所选会话和观察日不可见。")
    archive = research_materials.read_run_materials(store, sid, rid)
    selected = archive["materials"]
    page = {"sessionId": sid, "anchorRunId": anchor, "targetRunId": rid, "asOf": asOf,
            "date": target["input"]["date"], "coverage": archive["coverage"], "materials": [],
            "materialId": materialId, "text": None, "nextOffset": None}
    if materialId is None:
        page["materials"] = [{k: item[k] for k in ("id","kind","label","owner","version")}
                             for item in selected[offset:offset + limit]]
        if len(selected) > offset + limit:
            page["nextOffset"] = offset + limit
    else:
        item = next((m for m in selected if m["id"] == materialId), None)
        if item is None:
            raise HTTPException(404, "本轮没有冻结指定资料。")
        page["materials"] = [{k: item[k] for k in ("id","kind","label","owner","version")}]
        # The offset is a Unicode character index. The same size bound fits JSON/UTF-8 on the MCP transport.
        end = offset + limit * 256
        page["text"] = item["content"][offset:end]
        if end < len(item["content"]):
            page["nextOffset"] = end
    return page


@router.post("/sessions/{sid}/archive/{anchor}/material-proposals")
def propose(sid: str, anchor: str, body: EditProposal, request: Request,
            lease: str = Header(alias="X-Research-Run-Lease", min_length=1, max_length=160)):
    store = request.app.state.store
    with store._write() as conn:
        job = store._session_run(conn, sid, anchor)
        if conn.scalar(store._owner(conn, anchor, lease)) != "running":
            raise HTTPException(403, "仅会话中正在执行的研究可以提出资料修改。")
        bound = research_materials.bindings.c
        frozen = conn.scalar(select(bound.version).where(bound.task == anchor, bound.material == body.materialId))
        if frozen is None:
            raise HTTPException(403, "此轮没有冻结这项研究资料。")
        if frozen != body.baseVersion:
            raise HTTPException(409, "修改提案必须以本轮使用的资料版本为基础。")
        identity = [sid, job["rootId"], body.model_dump()]
        fingerprint = hashlib.sha256(json.dumps(identity, ensure_ascii=False, sort_keys=True).encode()).hexdigest()
        previous = conn.execute(select(proposals).where(proposals.c.fingerprint == fingerprint)).first()
        if previous:
            return public(previous)
        research_materials.validate_edit(conn, body.materialId, body.baseVersion, body.content)
        proposal_id = str(uuid4())
        conn.execute(insert(proposals).values(id=proposal_id, session=sid, task=anchor, fingerprint=fingerprint,
                     material=body.materialId, base=body.baseVersion, content=body.content, reason=body.reason,
                     requested_at=now(), status="pending"))
        return public(conn.execute(select(proposals).where(proposals.c.id == proposal_id)).one())


@router.get("/material-proposals")
def list_edits(request: Request, status: Literal["pending","confirmed","rejected"] | None = None,
               offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
    query = select(proposals)
    if status:
        query = query.where(proposals.c.status == status)
    with request.app.state.store.db.connect() as conn:
        rows = conn.execute(query.order_by(proposals.c.requested_at.desc(), proposals.c.id).offset(offset).limit(limit+1)).all()
    return {"proposals": [public(row,content=True) for row in rows[:limit]], "nextOffset": offset+limit if len(rows)>limit else None}


@router.post("/material-proposals/{proposal_id}/{decision}")
def decide(proposal_id: str, decision: Literal["confirm","reject"], request: Request,
           operator: str = Header(alias="X-Research-Decision")):
    if operator != "user" or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "请在控制台核对资料修改。")
    with request.app.state.store._write() as conn:
        row = conn.execute(select(proposals).where(proposals.c.id == proposal_id)).first()
        if row is None:
            raise HTTPException(404, "没有这条资料修改提案。")
        target = "confirmed" if decision == "confirm" else "rejected"
        if row.status == target:
            return public(row)
        if row.status != "pending":
            raise HTTPException(409, "此提案已处理。")
        version = None
        if decision == "confirm":
            if conn.scalar(select(session_archives.c.session_id).where(session_archives.c.session_id == row.session)):
                raise HTTPException(409, "已归档的研究会话不能批准新的资料修改。")
            changed = research_materials.edit_material(conn, row.material, row.base, row.content,
                                                       actor="proposal:" + row.id)
            version = changed["version"]
        conn.execute(update(proposals).where(proposals.c.id == row.id)
                     .values(status=target, result_version=version, decided_at=now()))
        return public(conn.execute(select(proposals).where(proposals.c.id == row.id)).one())
