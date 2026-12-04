"""Historical views and immutable, versioned evaluations of saved research evidence."""
from datetime import date, datetime, timezone
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Column, ForeignKey, JSON, String, Table, insert, select

from .review_calculations import evaluate, replay
from .store import request_hash, schema

router = APIRouter(prefix="/api/research")
REVIEW_VERSION = "1.0.0"
evaluations = Table(
    "research_evaluations", schema,
    Column("id", String(64), primary_key=True),
    Column("request_key", String(64), nullable=False, index=True),
    Column("task", String(36), ForeignKey("research_tasks.id"), nullable=False, index=True),
    Column("created_at", String(32), nullable=False),
    Column("result", JSON, nullable=False),
)


class EvaluationInput(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)
    taskId: str = Field(min_length=1, max_length=36)
    verificationTaskId: str | None = Field(None, min_length=1, max_length=36)
    horizon: Literal[1, 5] = 1
    feeBps: float = Field(3, ge=0, le=1000)
    slippageBps: float = Field(5, ge=0, le=1000)


def completed(store, task_id):
    task = store.task(task_id)
    if task is None:
        raise HTTPException(404, "找不到研究任务。")
    if task["status"] != "succeeded":
        raise HTTPException(409, "请先完成研究，再打开回放或评估。")
    return task


def evidence_bundle(store, task_id):
    return {"series": store.evidence(task_id), "extensions": store.extensions(task_id),
            "markets": store.markets(task_id), "comparisons": store.comparisons(task_id)}


@router.get("/tasks/{task_id}/replay")
def replay_task(request: Request, task_id: str, asOf: date | None = None):
    store = request.app.state.store
    task = completed(store, task_id)
    cursor = asOf.isoformat() if asOf else task["input"]["date"]
    if cursor > task["input"]["date"]:
        raise HTTPException(422, "回放日期不能超过原研究截止日。")
    try:
        return replay(task, evidence_bundle(store, task_id), cursor)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc


def stored(conn, ref):
    return conn.scalar(select(evaluations.c.result).where(evaluations.c.id == ref))


def reusable(conn, key):
    candidates = conn.scalars(select(evaluations.c.result).where(evaluations.c.request_key == key)
                              .order_by(evaluations.c.created_at.desc()))
    return next((item for item in candidates if not item["constraints"].get("temporarilyUnavailable")), None)


def verification_task(store, task, ref):
    if not ref or ref == task["id"]:
        return task
    verify = completed(store, ref)
    origin, other = task["input"], verify["input"]
    if origin["symbol"] != other["symbol"] or origin["mode"] != other["mode"] or other["date"] < origin["date"]:
        raise HTTPException(422, "验证任务须使用相同标的和来源，截止日应等于或晚于原研究。")
    return verify


def execution_constraints(loader, task, evidence, verify, cursor):
    stock = task["input"]["symbol"]
    mode = task["input"]["mode"]
    dates = [bar["date"] for group in (evidence, verify) for s in group["series"]
             if s.get("symbol") == stock for bar in s["bars"] if bar["date"] <= cursor]
    start = min(dates, default=cursor)
    fallback = {"symbol": stock, "from": start, "asOf": cursor, "source": "无可核验的个股成交条件",
                "complete": False, "sessions": []}
    if not dates or stock == "A股市场":
        return fallback
    try:
        return loader(["--execution-calendar", mode, stock, start, cursor], timeout=80)
    except HTTPException as error:
        if error.status_code == 429:
            raise
        return {**fallback, "source": "交易日历或交易约束暂缺", "detail": str(error.detail),
                "temporarilyUnavailable": error.status_code >= 500}


@router.post("/evaluations")
def save_evaluation(request: Request, body: EvaluationInput):
    store = request.app.state.store
    task = completed(store, body.taskId)
    verify = verification_task(store, task, body.verificationTaskId)
    same = verify["id"] == task["id"]
    args = {**body.model_dump(), "verificationTaskId": verify["id"]}
    key = request_hash([REVIEW_VERSION, args], None)
    with store.db.connect() as conn:
        cached = reusable(conn, key)
    if cached is not None:
        return cached
    evidence = evidence_bundle(store, task["id"])
    later = evidence if same else evidence_bundle(store, verify["id"])
    cursor = verify["input"]["date"]
    constraints = execution_constraints(request.app.state.review_data_cli, task, evidence, later, cursor)
    ref = request_hash([key, constraints], None)
    metrics = evaluate(task, evidence, later, cursor, body.horizon, body.feeBps, body.slippageBps, constraints)
    workflow = (task.get("config") or {}).get("workflow") or {}
    created = datetime.now(timezone.utc).isoformat()
    result = {**metrics, **args, "id": ref, "evaluationVersion": REVIEW_VERSION,
              "workflowId": workflow.get("id", "general"), "version": workflow.get("version"),
              "symbol": task["input"]["symbol"], "mode": task["input"]["mode"], "asOf": cursor,
              "researchAsOf": task["input"]["date"], "constraints": constraints, "createdAt": created}
    with store._write() as conn:
        existing = reusable(conn, key) or stored(conn, ref)
        if existing is not None:
            return existing
        conn.execute(insert(evaluations).values(id=ref, request_key=key, task=task["id"],
                                                 created_at=created, result=result))
    return result


@router.get("/evaluations")
def list_evaluations(request: Request, taskId: str, limit: int = Query(40, ge=1, le=200)):
    table = evaluations.c
    query = select(table.result).where(table.task == taskId).order_by(table.created_at.desc(), table.id).limit(limit)
    with request.app.state.store.db.connect() as conn:
        return {"evaluations": list(conn.scalars(query))}


@router.get("/evaluations/{ref}")
def read_evaluation(request: Request, ref: str):
    with request.app.state.store.db.connect() as conn:
        result = stored(conn, ref)
    if result is None:
        raise HTTPException(404, "找不到已保存的评估。")
    return result
