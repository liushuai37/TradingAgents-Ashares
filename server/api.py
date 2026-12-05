"""FastAPI host for the v1 A-share research console."""
import asyncio
from contextlib import asynccontextmanager
from datetime import date as Date
from datetime import datetime, timedelta, timezone
import json
import logging
import os
from pathlib import Path
import re
import subprocess
from threading import BoundedSemaphore
from typing import Annotated, Literal

from fastapi import FastAPI, Header, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, field_validator
from sqlalchemy.exc import SQLAlchemyError

from .comparisons import save_comparison, validate_research_comparison
from .archive_backtests import router as backtests_router
from .automatic_research import monitor_automatic, router as automatic_router
from .research_notifications import monitor_notifications, router as notification_router
from .chart_layers import router as chart_router
from .cockpit_archive import router as cockpit_archive_router
from .cockpit_market import router as cockpit_market_router
from .cockpit_stock import router as cockpit_stock_router
from .cockpit_portfolio import router as cockpit_portfolio_router
from .cycle_improvements import router as cycle_improvements_router
from .cycle_proposals import router as cycle_proposals_router
from .daily_framework_sync import monitor_daily_frameworks, router as daily_sync_router
from .dragon_sync import monitor_dragon, router as dragon_sync_router
from .chanlun.api import router as chanlun_router
from .instruments import InstrumentDirectory
from .framework_instances import router as framework_instance_router
from .session_risk import router as session_risk_router
from .session_exit import router as session_exit_router
from .session_disclosures import router as session_disclosures_router
from .minute_frameworks import monitor_minutes, router as minute_framework_router
from .log_capture import capture_logging
from .market_collection import router as market_collection_router
from .market_experiments import router as market_experiment_router
from .portfolio import router as portfolio_router
from .trade_correction_api import router as trade_correction_router
from .distribution_api import router as distribution_router
from .portfolio_cash import router as portfolio_cash_router
from .position_monitor import run_monitor
from .position_disclosures import run_disclosures
from .position_announcements import run_announcements
from .position_risk import router as position_risk_router
from .process_logs import process_stderr
from .research_frameworks import router as research_frameworks_router
from .research_cycles import router as research_cycles_router
from .research_comparison import router as research_comparison_router
from .research_search import router as research_search_router
from .reviews import router as review_router
from .rotation_watch_service import RotationWatchService
from .sector_rotation_sync import monitor_sector_rotation, router as sector_rotation_router
from .runtime_logs import RuntimeLogs, resolve_log_path
from .service_logs import ServiceRequestLog, router as service_log_router
from .session_archive import evidence_bundle, router as session_archive_router
from .session_portfolio_archive import router as session_portfolio_router
from .session_proposals import router as session_proposals_router
from .material_proposals import router as material_proposal_router
from .research_materials import router as material_router
from .settings import settings_router, resolve_task_config
from .store import Store, TERMINAL
from .worker import Workers, database_url, worker_command
from .workflows import resolve_workflow, router as workflows_router, validate_retry

ROOT = Path(__file__).resolve().parents[1]
logger = logging.getLogger(__name__)
TASKS = "/api/research/tasks"
SESSIONS = "/api/research/sessions"
DATA_SLOTS = BoundedSemaphore(2)
DATA_ERRORS = {"invalid": 422, "unsupported": 422, "not_configured": 503, "rejected": 403,
               "quota": 429, "rate_limited": 429, "no_data": 404, "too_large": 422}


class RunQuestion(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    date: Date
    question: str = Field(min_length=1, max_length=2000)
    frameworkInstanceIds: list[Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]] | None = Field(None, max_length=8)

    @field_validator("date")
    @classmethod
    def historical_date(cls, value):
        if value > datetime.now(timezone(timedelta(hours=8))).date():
            raise ValueError("研究日期不能晚于上海当地日期")
        return value


class ResearchInput(RunQuestion):
    symbol: str = Field(pattern=r"^(?:A股市场|[0-9]{6}\.(SH|SZ|BJ)|T[0-9]{6}\.SH)$")
    mode: Literal["offline", "tushare"]
    modelProfile: str | None = Field(None, min_length=1, max_length=200)
    depth: Literal["quick", "standard", "deep"] | None = None
    comparisonId: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")
    marketId: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")
    cockpitSnapshotId: str | None = Field(None, pattern=r"^[0-9a-f]{64}$")
    workflowId: str | None = Field(None, pattern=r"^[a-z][a-z0-9-]{0,63}$")


def instrument_cache_dir(database):
    if configured := os.getenv("RESEARCH_INSTRUMENT_CACHE_DIR"):
        return Path(configured)
    if database.get_backend_name() == "sqlite":
        if not database.database or database.database == ":memory:":
            return None
        return Path(database.database).resolve().parent / "instruments"
    return ROOT / ".research" / "instruments"


async def expire_abandoned_jobs(store, stop):
    unavailable = False
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=5)
        except TimeoutError:
            try:
                await asyncio.to_thread(store.reap_expired)
            except SQLAlchemyError as error:
                if not unavailable:
                    await asyncio.to_thread(logger.warning, "任务租约检查暂不可用", exc_info=error)
                unavailable = True
            else:
                if unavailable:
                    await asyncio.to_thread(logger.info, "任务租约检查已恢复")
                unavailable = False


@asynccontextmanager
async def lifespan(app):
    url = database_url()
    logs = RuntimeLogs(resolve_log_path(url))
    app.state.logs = logs
    with capture_logging(logs):
        try:
            store = Store(url)
        except SQLAlchemyError:
            logger.exception("研究数据库连接失败")
            raise
        app.state.store = store
        app.state.review_data_cli = run_data_cli
        app.state.workers = Workers(store, worker_command, logs=logs) if os.getenv("RESEARCH_EMBEDDED_WORKER", "1") != "0" else None
        app.state.instruments = InstrumentDirectory(load_instrument_directory, cache_dir=instrument_cache_dir(store.db.url))
        stop = asyncio.Event()
        reaper = asyncio.create_task(expire_abandoned_jobs(store, stop))
        position_watch = asyncio.create_task(run_monitor(store, stop))
        disclosure_watch = asyncio.create_task(run_disclosures(store, stop))
        announcement_watch = asyncio.create_task(run_announcements(store, stop))
        minute_watch = asyncio.create_task(monitor_minutes(store, stop))
        daily_watch = asyncio.create_task(monitor_daily_frameworks(store, stop))
        dragon_watch = asyncio.create_task(monitor_dragon(store, stop))
        sector_watch = asyncio.create_task(monitor_sector_rotation(store, stop))
        automatic_watch = asyncio.create_task(monitor_automatic(store, stop))
        notifications = asyncio.create_task(monitor_notifications(store, stop))
        watch = RotationWatchService(store, run_data_cli, enabled=os.getenv("RESEARCH_ROTATION_WATCH_ENABLED", "1") != "0")
        app.state.rotation_watch = watch
        watch_task = asyncio.create_task(watch.run())
        try:
            logger.info("Web 服务已启动")
            yield
        finally:
            stop.set()
            watch.stop()
            await asyncio.gather(reaper, watch_task, position_watch, disclosure_watch, announcement_watch,
                                 minute_watch, daily_watch, dragon_watch, sector_watch, automatic_watch, notifications)
            app.state.instruments.close()
            if app.state.workers is not None:
                app.state.workers.close()
            store.db.dispose()
            logger.info("Web 服务已停止")


app = FastAPI(title="A 股研究控制台", lifespan=lifespan)
app.add_middleware(ServiceRequestLog)
app.include_router(service_log_router)
app.include_router(settings_router)
app.include_router(chart_router)
app.include_router(automatic_router)
app.include_router(notification_router)
app.include_router(cockpit_archive_router)
app.include_router(cockpit_market_router)
app.include_router(cockpit_stock_router)
app.include_router(cockpit_portfolio_router)
app.include_router(chanlun_router)
app.include_router(market_collection_router)
app.include_router(market_experiment_router)
app.include_router(research_frameworks_router)
app.include_router(framework_instance_router)
app.include_router(daily_sync_router)
app.include_router(dragon_sync_router)
app.include_router(sector_rotation_router)
app.include_router(minute_framework_router)
app.include_router(session_archive_router)
app.include_router(session_portfolio_router)
app.include_router(session_risk_router)
app.include_router(session_exit_router)
app.include_router(session_disclosures_router)
app.include_router(session_proposals_router)
app.include_router(material_router)
app.include_router(material_proposal_router)
app.include_router(workflows_router)
app.include_router(review_router)
app.include_router(research_cycles_router)
app.include_router(research_search_router)
app.include_router(research_comparison_router)
app.include_router(backtests_router)
app.include_router(cycle_proposals_router)
app.include_router(cycle_improvements_router)
app.include_router(portfolio_router)
app.include_router(trade_correction_router)
app.include_router(distribution_router)
app.include_router(portfolio_cash_router)
app.include_router(position_risk_router)


def run_data_process(args, *, max_bytes=1024 * 1024, timeout=40):
    try:
        with process_stderr(getattr(app.state, "logs", None), "tushare.cli") as stderr:
            child = subprocess.run([*worker_command("scripts/tushare.ts"), *args], cwd=ROOT,
                                   stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=stderr,
                                   env={**os.environ, "RESEARCH_LOG_STDERR": "1"}, timeout=timeout, check=False)
        if len(child.stdout) > max_bytes + 1:  # CLI writes a terminating newline.
            raise HTTPException(502, "行情查询返回的数据过大。")
        result = json.loads(child.stdout)
        if not isinstance(result, dict):
            raise HTTPException(502, "行情查询返回了无效结果。")
        if child.returncode:
            error = result.get("error")
            if not isinstance(error, dict) or not isinstance(error.get("message"), str):
                raise HTTPException(502, "行情查询失败。")
            raise HTTPException(DATA_ERRORS.get(error.get("kind"), 502), error["message"])
        return result
    except subprocess.TimeoutExpired:
        raise HTTPException(504, "Tushare 行情查询超时。")
    except (OSError, RuntimeError, ValueError):
        raise HTTPException(502, "行情查询进程不可用。")


def run_data_cli(args, **limits):
    if not DATA_SLOTS.acquire(blocking=False):
        raise HTTPException(429, "已有两项行情查询在执行，请稍后再试。")
    try:
        return run_data_process(args, **limits)
    finally:
        DATA_SLOTS.release()


def load_instrument_directory(kind):
    return run_data_process(["--instruments", kind], max_bytes=16 * 1024 * 1024, timeout=180)


@app.get("/api/data/ashares/rotation-watch")
async def rotation_watch():
    return app.state.rotation_watch.status()


@app.post("/api/data/ashares/rotation-watch/refresh", status_code=202)
async def refresh_rotation_watch():
    return app.state.rotation_watch.refresh()


@app.get("/api/data/tushare/instruments")
def data_instruments(kind: Literal["stock", "index", "industry"], q: str = Query("", max_length=100),
                     limit: int = Query(20, ge=1, le=200), offset: int = Query(0, ge=0)):
    return app.state.instruments.search(kind, q, limit, offset)


@app.get("/api/data/tushare/datasets")
def data_catalog():
    return run_data_cli(["--list"])


@app.get("/api/data/tushare/query")
def data_query(dataset: str = Query(pattern=r"^[a-z][a-z0-9_]{0,49}$"), asOf: Date = Query(),
               symbol: str | None = Query(None, pattern=r"^[0-9A-Za-z.]{1,40}$"),
               start: Date | None = Query(None, alias="from"), limit: int = Query(50, ge=1, le=200)):
    return run_data_cli([dataset, symbol or "-", asOf.isoformat(), start.isoformat() if start else "-", str(limit)])


@app.get("/api/data/ashares/comparison")
def compare_instruments(mode: Literal["offline", "tushare"], symbol: str = Query(min_length=1, max_length=12),
                        start: Date = Query(alias="from"), asOf: Date = Query(),
                        benchmark: str = Query("000300.SH", min_length=1, max_length=40),
                        industry: str | None = Query(None, min_length=1, max_length=12)):
    args = ["--comparison", mode, symbol.upper(), start.isoformat(), asOf.isoformat(), benchmark.upper()]
    if industry:
        args.append(industry.upper())
    return save_comparison(app.state.store, run_data_cli(args))


@app.get("/api/data/ashares/market/{kind}")
def market_study(kind: Literal["breadth", "rotation"], mode: Literal["offline", "tushare"],
                 start: Date = Query(alias="from"), asOf: Date = Query()):
    args = ["--market", kind, mode, start.isoformat(), asOf.isoformat()]
    result = run_data_cli(args, max_bytes=8 * 1024 * 1024, timeout=180)
    return app.state.store.save_market(result)


@app.post(TASKS, status_code=202)
def start(data: ResearchInput, request: Request, idempotency_key: str | None = Header(None, min_length=1, max_length=160)):
    store = app.state.store
    payload = data.model_dump(mode="json", exclude_none=True)
    existing = store.existing_request(payload, idempotency_key)
    if existing:
        request.state.log_task_id = existing["id"]
        return existing
    workflow = resolve_workflow(payload)
    if data.marketId:
        if data.comparisonId:
            raise HTTPException(422, "请选择一份起始研究快照。")
        query = store.load_market(data.marketId)["data"]["query"]
        if data.symbol != "A股市场" or (query["mode"], query["asOf"]) != (data.mode, data.date.isoformat()):
            raise HTTPException(422, "这份市场快照适用于相同来源、截止日的 A 股市场研究。")
    if data.comparisonId:
        validate_research_comparison(store, data.comparisonId, payload)
    job = store.enqueue(payload, resolve_task_config(store, payload, workflow), idempotency_key)
    request.state.log_task_id = job["id"]
    return job


@app.post(TASKS + "/{task_id}/cancel")
def cancel_task(task_id: str):
    return app.state.store.cancel(task_id)


@app.get(SESSIONS)
def list_sessions(limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0),
                  symbol: str | None = Query(None, pattern=r"(?i)^(?:A股市场|[0-9]{6}(?:\.(?:SH|SZ|BJ))?|T[0-9]{6}\.SH)$")):
    return {"sessions": app.state.store.sessions(limit, offset, symbol.upper() if symbol else None)}


@app.get(SESSIONS + "/{session_id}")
def get_session(session_id: str):
    session = app.state.store.session(session_id)
    if session is None:
        raise HTTPException(404, "研究会话不存在")
    return session


@app.get(SESSIONS + "/{session_id}/history")
def session_history(session_id: str, limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0)):
    return {"runs": app.state.store.session_history(session_id, limit, offset)}


@app.put(SESSIONS + "/{session_id}/archive")
def archive_session(session_id: str):
    return app.state.store.archive_session(session_id)


@app.get(SESSIONS + "/{session_id}/runs/{run_id}/journal")
def run_journal(session_id: str, run_id: str, after: int = Query(-1, ge=-1), limit: int = Query(50, ge=1, le=100)):
    return app.state.store.run_journal(session_id, run_id, after, limit)


@app.get(SESSIONS + "/{session_id}/runs/{run_id}/checkpoint")
def run_checkpoint(session_id: str, run_id: str):
    return app.state.store.run_checkpoint(session_id, run_id)


@app.post(SESSIONS + "/{session_id}/runs", status_code=202)
def continue_session(session_id: str, data: RunQuestion, request: Request,
                     idempotency_key: str | None = Header(None, min_length=1, max_length=160)):
    store = app.state.store
    history = store.session_history(session_id, limit=1)
    previous = history[0] if history else {"input": get_session(session_id), "config": None}
    # An attachment is pinned to its original observation date. A follow-up starts with fresh evidence.
    fields = ("symbol", "mode", "workflowId", "modelProfile", "depth", "frameworkInstanceIds")
    inherited = {k: previous["input"][k] for k in fields if k in previous["input"]}
    if not inherited.get("symbol") or not inherited.get("mode"):
        raise HTTPException(409, "原任务缺少研究对象或数据来源，请发起新的研究。")
    payload = {**inherited, **data.model_dump(mode="json", exclude_none=True)}
    job = store.existing_request(payload, idempotency_key, session_id=session_id)
    if job is None:
        resolve_workflow(payload)
        validate_retry(payload, previous["config"])
        config = previous["config"] or resolve_task_config(store, payload, resolve_workflow(payload))
        job = store.enqueue(payload, config, idempotency_key, session_id=session_id)
    request.state.log_task_id = job["id"]
    return job


@app.post(TASKS + "/{task_id}/retry", status_code=202)
def retry_task(task_id: str, request: Request, idempotency_key: str | None = Header(None, min_length=1, max_length=160)):
    store = app.state.store
    original = get_task(task_id)
    if original["status"] not in ("failed", "cancelled"):
        raise HTTPException(409, "仅失败或已取消的任务可以重试。")
    payload = original["input"]
    existing = store.existing_request(payload, idempotency_key, task_id)
    if existing:
        request.state.log_task_id = existing["id"]
        return existing
    validate_retry(payload, original["config"])
    config = original["config"] if original["config"] is not None else resolve_task_config(store, payload)
    job = store.enqueue(payload, config, idempotency_key, task_id)
    request.state.log_task_id = job["id"]
    return job


@app.get(TASKS + "/{task_id}")
def get_task(task_id: str):
    job = app.state.store.task(task_id)
    if job is None:
        raise HTTPException(404, "研究任务不存在")
    return job


@app.get(TASKS)
def list_tasks(limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0),
               status: Literal["queued", "running", "cancelling", "cancelled", "succeeded", "failed"] | None = None,
               symbol: str | None = Query(None, pattern=r"(?i)^(?:A股市场|[0-9]{6}(?:\.(?:SH|SZ|BJ))?|T[0-9]{6}\.SH)$")):
    return {"tasks": app.state.store.history(limit, offset, status, symbol.upper() if symbol else None)}


@app.get(TASKS + "/{task_id}/evidence")
def get_evidence(task_id: str):
    get_task(task_id)
    return evidence_bundle(app.state.store, task_id)


@app.get(TASKS + "/{task_id}/report")
def get_report(task_id: str):
    job = get_task(task_id)
    if job["status"] != "succeeded":
        raise HTTPException(409, job["error"] or "报告尚未就绪")
    return app.state.store.report(task_id)


async def research_stream(task_id, after):
    cursor = after
    idle = 0
    last_status = None
    while True:
        # Read status first so completion can never overtake its final events.
        job = await asyncio.to_thread(get_task, task_id)
        if job["status"] != last_status and job["status"] not in TERMINAL:
            last_status = job["status"]
            yield f"event: status\ndata: {json.dumps({'status': last_status})}\n\n"
        envelopes = await asyncio.to_thread(app.state.store.since, task_id, cursor)
        for envelope in envelopes:
            cursor = envelope["seq"]
            yield f"id: {cursor}\nevent: progress\ndata: {json.dumps(envelope, ensure_ascii=False)}\n\n"
        if len(envelopes) == 100:
            continue
        if job["status"] in TERMINAL:
            payload = {"status": job["status"], "error": job["error"]}
            yield f"event: terminal\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
            return
        idle = 0 if envelopes else idle + 1
        if idle == 60:
            yield ": heartbeat\n\n"
            idle = 0
        await asyncio.sleep(0.15)


@app.get(TASKS + "/{task_id}/events")
def stream_events(task_id: str, after: int = Query(-1, ge=-1, le=10**15 - 1),
                  last_event_id: str | None = Header(None)):
    get_task(task_id)
    if last_event_id is not None:
        if not re.fullmatch(r"[0-9]{1,15}", last_event_id):
            raise HTTPException(400, "事件游标无效")
        after = max(after, int(last_event_id))

    return StreamingResponse(research_stream(task_id, after), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


if (ROOT / "web/dist/index.html").is_file():
    app.mount("/", StaticFiles(directory=ROOT / "web/dist", html=True), name="console")
