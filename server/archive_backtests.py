"""Store reproducible forward observations against a single published replay archive."""
from datetime import date, datetime, timezone
import sqlite3
from threading import BoundedSemaphore
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Path, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import JSON, Column, String, Table, insert, select

from market_research.archive_backtest import validate_archive
from market_research.frameworks.archives import archived_runs
from .store import schema

router = APIRouter(prefix="/api/research/backtests")
calculations = BoundedSemaphore(2)
results = Table("research_archive_backtests", schema,
    Column("id", String(64), primary_key=True), Column("recorded_at", String(32), nullable=False),
    Column("report", JSON, nullable=False))


class StudyInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    runId: str = Field(pattern=r"^[a-f0-9]{64}$")
    fromDate: date
    toDate: date
    observedThrough: date
    horizon: Literal[1,5,20] = 5


@router.get("/archives")
def available_archives():
    sources = {}
    for a in archived_runs():
        replay = a.manifest.get("replay") or {}
        if replay.get("first_observation") and (a.path.parent / "snapshot.json").is_file():
            sources[a.entry["runId"]] = {**a.entry, "from":replay["first_observation"],
                "to":replay["last_observation"], "retrievedAt":a.manifest["data"].get("snapshot_created_at")}
    return {"archives": sorted(sources.values(), key=lambda r:(r["symbol"],r["asOf"],r["runId"]))}


@router.post("")
def run_study(body: StudyInput, request: Request):
    if not calculations.acquire(blocking=False):
        raise HTTPException(429, "已有两项历史检验正在计算，请稍后重试。")
    try:
        report = validate_archive(body.runId, body.fromDate.isoformat(), body.toDate.isoformat(),
                                  body.observedThrough.isoformat(), body.horizon)
    except KeyError as exc:
        raise HTTPException(404, str(exc.args[0])) from exc
    except ValueError as exc:
        raise HTTPException(422, "不能完成该区间的检验。"+str(exc)) from exc
    except (OSError, sqlite3.DatabaseError) as exc:
        raise HTTPException(409, "行情或结构归档无法读取。") from exc
    finally:
        calculations.release()
    with request.app.state.store._write() as conn:
        if not conn.scalar(select(results.c.id).where(results.c.id==report["resultId"])):
            conn.execute(insert(results).values(id=report["resultId"],report=report,
                         recorded_at=datetime.now(timezone.utc).isoformat(timespec="microseconds")))
    return report


@router.get("/{result_id}")
def read_study(result_id: Annotated[str, Path(pattern="^[a-f0-9]{64}$")], request: Request):
    with request.app.state.store.db.connect() as conn:
        report = conn.scalar(select(results.c.report).where(results.c.id==result_id))
    if report is None:
        raise HTTPException(404, "未保存此历史检验。")
    return report


@router.get("/{result_id}/summary")
def summary(result_id: Annotated[str, Path(pattern="^[a-f0-9]{64}$")], asOf: date, knownAt: datetime, request: Request):
    if knownAt.tzinfo is None or knownAt > datetime.now(timezone.utc):
        raise HTTPException(422, "请选择已经到达的带时区查询时间。")
    with request.app.state.store.db.connect() as conn:
        row = conn.execute(select(results).where(results.c.id == result_id)).first()
    if row is None or datetime.fromisoformat(row.recorded_at) > knownAt or row.report["observedThrough"] > asOf.isoformat():
        raise HTTPException(404, "该检验结果在所选时点尚不可用。")
    keys = ("resultId","runId","symbol","from","to","observedThrough","horizon","counts","meanAdjustedReturnPct",
            "version","ruleVersion","dataVersion","retrievedAt","availability","audit")
    return {**{k:row.report[k] for k in keys}, "recordedAt":row.recorded_at}
