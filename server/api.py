"""Single-worker FastAPI host for the v1 A-share console."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import date as Date
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from threading import BoundedSemaphore, Lock
from typing import Literal
from uuid import uuid4

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.responses import StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, field_validator

from .instruments import InstrumentDirectory
from .store import Store

ROOT = Path(__file__).resolve().parents[1]
TASKS = "/api/research/tasks"
DATA_SLOTS = BoundedSemaphore(2)
DATA_ERRORS = {"invalid": 422, "unsupported": 422, "not_configured": 503, "rejected": 403,
               "quota": 429, "rate_limited": 429, "no_data": 404, "too_large": 422}


class ResearchInput(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    symbol: str = Field(pattern=r"^(?:[0-9]{6}\.(SH|SZ|BJ)|T[0-9]{6}\.SH)$")
    date: Date
    question: str = Field(min_length=1, max_length=2000)
    mode: Literal["offline", "tushare"]

    @field_validator("date")
    @classmethod
    def historical_date(cls, value):
        if value > datetime.now(timezone(timedelta(hours=8))).date():
            raise ValueError("研究日期不能晚于上海当地日期")
        return value


def database_url():
    if url := os.getenv("RESEARCH_DATABASE_URL"):
        return url
    directory = ROOT / ".research"
    directory.mkdir(exist_ok=True)
    return f"sqlite:///{(directory / 'console.sqlite3').as_posix()}"


def instrument_cache_dir(database):
    if configured := os.getenv("RESEARCH_INSTRUMENT_CACHE_DIR"):
        return Path(configured)
    if database.get_backend_name() == "sqlite":
        if not database.database or database.database == ":memory:":
            return None
        return Path(database.database).resolve().parent / "instruments"
    return ROOT / ".research" / "instruments"


def worker_command(script="src/web/worker.ts"):
    # npm ci installs the same Bun runtime the release uses for tests and compilation.
    # The npm package names its native binary bun.exe on every supported OS.
    local = ROOT / "node_modules" / "bun" / "bin" / "bun.exe"
    runtime = str(local) if local.is_file() else shutil.which("bun")
    if not runtime:
        raise RuntimeError("找不到 Bun。请在仓库根目录执行 npm ci。")
    return [runtime, str(ROOT / script)]


def public_error(message):
    for key, secret in os.environ.items():
        if secret and (key.endswith(("_TOKEN", "_API_KEY", "_PASSWORD")) or key == "RESEARCH_DATABASE_URL"):
            message = message.replace(secret, "***")
    return message[:1000]


class Workers:
    def __init__(self, store):
        self.store = store
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.slots = BoundedSemaphore(2)
        self.lock = Lock()
        self.children = set()
        self.closing = False

    def start(self, data):
        if not self.slots.acquire(blocking=False):
            raise HTTPException(429, "已有两项研究在执行，请稍后再试。")
        try:
            job = dict(id=str(uuid4()), status="running", input=data, error=None)
            job = self.store.create(job)
            self.pool.submit(self.run, job)
            return job
        except Exception:
            self.slots.release()
            raise

    def run(self, job):
        child = None
        try:
            with self.lock:
                if self.closing:
                    raise RuntimeError("研究服务已关闭")
                child = subprocess.Popen(worker_command(), cwd=ROOT, stdin=subprocess.PIPE,
                                         stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
                self.children.add(child)
            child.stdin.write(json.dumps(job["input"], ensure_ascii=False).encode())
            child.stdin.close()
            report = error = None
            with child.stdout:
                for line in child.stdout:
                    frame = json.loads(line)
                    if "event" in frame:
                        self.store.event(job["id"], frame["event"], frame.get("series"), frame.get("table"))
                    elif "report" in frame:
                        report = frame["report"]
                    elif "error" in frame:
                        error = frame["error"]
            if child.wait() or error or report is None:
                raise RuntimeError(error or "研究进程结束，未生成完整报告。")
            self.store.finish(job["id"], "succeeded", report=report)
        except Exception as exc:
            self.store.finish(job["id"], "failed", error=public_error(str(exc)))
        finally:
            if child is not None:
                if child.poll() is None:
                    child.kill()
                child.wait()
                with self.lock:
                    self.children.discard(child)
            self.slots.release()

    def close(self):
        with self.lock:
            self.closing = True
            for child in self.children:
                if child.poll() is None:
                    child.terminate()
        self.pool.shutdown(wait=True)


@asynccontextmanager
async def lifespan(app):
    store = Store(database_url())
    app.state.store = store
    app.state.workers = Workers(store)
    app.state.instruments = InstrumentDirectory(load_instrument_directory, cache_dir=instrument_cache_dir(store.db.url))
    try:
        yield
    finally:
        app.state.instruments.close()
        app.state.workers.close()
        store.db.dispose()


app = FastAPI(title="A 股研究控制台", lifespan=lifespan)


def run_data_process(args, *, max_bytes=1024 * 1024, timeout=40):
    try:
        child = subprocess.run([*worker_command("scripts/tushare.ts"), *args], cwd=ROOT,
                               stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                               timeout=timeout, check=False)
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


def run_data_cli(args):
    if not DATA_SLOTS.acquire(blocking=False):
        raise HTTPException(429, "已有两项行情查询在执行，请稍后再试。")
    try:
        return run_data_process(args)
    finally:
        DATA_SLOTS.release()


def load_instrument_directory(kind):
    return run_data_process(["--instruments", kind], max_bytes=16 * 1024 * 1024, timeout=180)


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


@app.post(TASKS, status_code=202)
def start(data: ResearchInput):
    return app.state.workers.start(data.model_dump(mode="json"))


@app.get(TASKS + "/{task_id}")
def get_task(task_id: str):
    job = app.state.store.task(task_id)
    if job is None:
        raise HTTPException(404, "研究任务不存在")
    return job


@app.get(TASKS)
def list_tasks(limit: int = Query(50, ge=1, le=200), offset: int = Query(0, ge=0)):
    return {"tasks": app.state.store.history(limit, offset)}


@app.get(TASKS + "/{task_id}/evidence")
def get_evidence(task_id: str):
    get_task(task_id)
    tables = app.state.store.tables(task_id)
    return {"series": app.state.store.evidence(task_id), **({"tables": tables} if tables else {})}


@app.get(TASKS + "/{task_id}/report")
def get_report(task_id: str):
    job = get_task(task_id)
    if job["status"] != "succeeded":
        raise HTTPException(409, job["error"] or "报告尚未就绪")
    return app.state.store.report(task_id)


@app.get(TASKS + "/{task_id}/events")
def stream_events(task_id: str, after: int = Query(-1, ge=-1, le=10**15 - 1),
                  last_event_id: str | None = Header(None)):
    get_task(task_id)
    if last_event_id is not None:
        if not re.fullmatch(r"[0-9]{1,15}", last_event_id):
            raise HTTPException(400, "事件游标无效")
        after = max(after, int(last_event_id))

    async def stream():
        cursor = after
        idle = 0
        while True:
            # Read status first so completion can never overtake its final events.
            job = await asyncio.to_thread(get_task, task_id)
            envelopes = await asyncio.to_thread(app.state.store.since, task_id, cursor)
            for envelope in envelopes:
                cursor = envelope["seq"]
                yield f"id: {cursor}\nevent: progress\ndata: {json.dumps(envelope, ensure_ascii=False)}\n\n"
            if len(envelopes) == 100:
                continue
            if job["status"] != "running":
                payload = {"status": job["status"], "error": job["error"]}
                yield f"event: terminal\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n"
                return
            idle = 0 if envelopes else idle + 1
            if idle == 60:
                yield ": heartbeat\n\n"
                idle = 0
            await asyncio.sleep(0.15)

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


if (ROOT / "web/dist/index.html").is_file():
    app.mount("/", StaticFiles(directory=ROOT / "web/dist", html=True), name="console")
