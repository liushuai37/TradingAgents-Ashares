"""Query local service logs and capture API outcomes without recording request contents."""
import asyncio
from datetime import datetime, timezone
from time import perf_counter
from typing import Literal

from fastapi import APIRouter, HTTPException, Query, Request, Response

from .runtime_logs import RuntimeLogUnavailable

router = APIRouter()
LOG_PATH = "/api/system/logs"


def utc_bound(value):
    if value is None:
        return None
    if value.utcoffset() is None:
        raise HTTPException(422, "查询时间需要包含时区。")
    try:
        return value.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        raise HTTPException(422, "查询时间超出支持范围。") from None


@router.get(LOG_PATH)
def service_logs(request: Request, response: Response, since: datetime | None = None,
                 until: datetime | None = None, level: Literal["DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"] | None = None,
                 source: Literal["api", "worker", "service", "engine"] | None = None,
                 kind: Literal["output", "request", "all"] = "all",
                 query: str = Query("", max_length=160), before: int | None = Query(None, ge=1, le=2**63 - 1),
                 limit: int = Query(50, ge=1, le=100)):
    since, until = utc_bound(since), utc_bound(until)
    if since and until and since > until:
        raise HTTPException(422, "开始时间不能晚于结束时间。")
    response.headers["Cache-Control"] = "no-store"
    try:
        return request.app.state.logs.search(since=since, until=until, level=level, source=source, kind=kind,
                                             query=query, before=before, limit=limit)
    except RuntimeLogUnavailable:
        raise HTTPException(503, "暂时无法读取本机运行日志。") from None


def record_request(scope, status, elapsed_ms):
    route = getattr(scope.get("route"), "path", "")
    params = scope.get("path_params", {})
    task_id = scope.get("state", {}).get("log_task_id") or params.get("task_id") or params.get("task")
    if status >= 500:
        level, message = "ERROR", "API 请求发生错误"
    elif status >= 400:
        level, message = "WARNING", "API 请求未成功"
    else:
        level, message = "INFO", "API 请求完成"
    scope["app"].state.logs.record(level, "api", message, task_id=task_id, method=scope["method"],
                                   route=route if route.startswith("/api/") else "/api",
                                   status=status, duration_ms=elapsed_ms)


class ServiceRequestLog:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        path = scope.get("path", "")
        if scope["type"] != "http" or not path.startswith("/api/") or path.rstrip("/") == LOG_PATH:
            return await self.app(scope, receive, send)

        start = perf_counter()
        status = 500
        recorded = False

        async def record(code):
            nonlocal recorded
            if recorded:
                return
            recorded = True
            await asyncio.to_thread(record_request, scope, code, round((perf_counter() - start) * 1000))

        async def send_response(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            elif message["type"] == "http.response.body" and not message.get("more_body", False):
                await record(status)
            await send(message)

        try:
            await self.app(scope, receive, send_response)
        except Exception:
            await record(500)
            raise
