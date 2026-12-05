"""Same-origin access to the shared market service's operational monitors."""
import json
import os
from datetime import date, datetime, timedelta, timezone
from http.client import HTTPException as HTTPTransportError
from typing import Literal
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, build_opener

from fastapi import APIRouter, HTTPException, Query, Response
from pydantic import AwareDatetime

from market_research.tushare import _NoRedirect

router = APIRouter(prefix="/api/market-monitor")
SHANGHAI = timezone(timedelta(hours=8))


def _read_monitor(endpoint, response, params=None, *, method="GET"):
    base = os.getenv("MARKET_DATA_URL", "http://127.0.0.1:8091").rstrip("/")
    headers = {"Accept": "application/json"}
    if token := os.getenv("MARKET_READ_TOKEN", "").strip():
        headers["Authorization"] = "Bearer " + token
    try:
        parts = urlsplit(base)
        if (parts.scheme not in {"http", "https"} or not parts.hostname or parts.username
                or parts.password or parts.query or parts.fragment):
            raise ValueError("invalid service URL")
        query = "?" + urlencode(params) if params else ""
        request = Request(f"{base}/v1/market/{endpoint}{query}", headers=headers, method=method)
        with build_opener(_NoRedirect()).open(request, timeout=10) as upstream:
            limit = 2 * 1024 * 1024
            raw = upstream.read(limit + 1)
            if len(raw) > limit:
                raise ValueError("oversize monitor response")
            data = json.loads(raw)
            if not isinstance(data, dict):
                raise ValueError("unexpected monitor response")
    except HTTPError as exc:
        exc.close()
        if exc.code in {401, 403}:
            raise HTTPException(503, "行情服务未授权读取监控，请核对服务端读取凭据。") from None
        if exc.code == 404:
            raise HTTPException(503, "当前行情服务未提供此监控接口。") from None
        raise HTTPException(503, "行情服务暂时无法提供监控数据。") from None
    except (HTTPTransportError, OSError, ValueError):
        raise HTTPException(503, "无法读取行情服务的监控数据。") from None
    response.headers["Cache-Control"] = "no-store"
    return data


@router.get("/daily-collection")
def daily_collection(response: Response, trade_date: date | None = Query(None, alias="date")):
    day = (trade_date or datetime.now(SHANGHAI).date()).isoformat()
    report = _read_monitor("daily-collection", response, {"tradeDate": day})
    if report.get("tradeDate") != day:
        raise HTTPException(503, "行情服务返回的交易日期与查询日期不一致。")
    return report


@router.get("/service-metrics")
def service_metrics(response: Response):
    return _read_monitor("service-metrics", response)


@router.get("/minute-receipts")
def minute_receipts(
    response: Response,
    trade_date: date = Query(alias="date"),
    known_at: AwareDatetime | None = Query(None, alias="knownAt"),
    symbol: str | None = Query(None, pattern=r"(?i)^[0-9]{6}\.(SH|SZ|BJ)$"),
    minute: str | None = Query(None, pattern=r"^(?:09:(?:3[1-9]|[45][0-9])|10:[0-5][0-9]|11:(?:[0-2][0-9]|30)|13:(?:0[1-9]|[1-5][0-9])|14:[0-5][0-9]|15:00)$"),
):
    now = datetime.now(timezone.utc)
    boundary = known_at or now
    if boundary > now or trade_date > boundary.astimezone(SHANGHAI).date():
        raise HTTPException(422, "观察时刻必须介于交易日开始和当前时间之间。")
    code = symbol.upper() if symbol else None
    if code and ((code.startswith("900") and code.endswith(".SH")) or (code.startswith("200") and code.endswith(".SZ"))):
        raise HTTPException(422, "请输入 A 股证券代码。")
    params = {"tradeDate": trade_date.isoformat(), "knownAt": boundary.isoformat()}
    if code:
        params["symbol"] = code
    if minute:
        params["minute"] = minute
    report = _read_monitor("minute-receipts", response, params)
    try:
        observed = datetime.fromisoformat(report["knownAt"].replace("Z", "+00:00"))
        rows = report["rows"]
        valid_slots = isinstance(rows, list) and (minute is None or [row["minute"] for row in rows] == [minute])
    except (KeyError, TypeError, ValueError, AttributeError):
        raise HTTPException(503, "行情服务返回的分钟回执格式无效。") from None
    if (report.get("tradeDate") != trade_date.isoformat() or report.get("symbol") != code
            or observed != boundary or not valid_slots):
        raise HTTPException(503, "行情服务返回的分钟回执范围与查询条件不一致。")
    return report


@router.get("/collection-progress")
def collection_progress(
    response: Response,
    dataset: Literal["daily", "adj_factor", "suspend_d", "minute"],
    trade_date: date | None = Query(None, alias="date"),
    symbol: str = Query("", pattern=r"(?i)^(?:[0-9]{1,6}|[0-9]{6}\.(?:SH|SZ|BJ))?$"),
    offset: int = Query(0, ge=0, le=2_147_483_647),
    limit: int = Query(20, ge=0, le=50),
    result: Literal["all", "success", "failed", "unfinished"] = "all",
):
    day = (trade_date or datetime.now(SHANGHAI).date()).isoformat()
    params = {"tradeDate": day, "dataset": dataset, "offset": offset, "limit": limit}
    if symbol:
        params["symbol"] = symbol.upper()
    if result != "all":
        params["result"] = result
    report = _read_monitor("collection-progress", response, params)
    if report.get("tradeDate") != day or report.get("dataset") != dataset:
        raise HTTPException(503, "行情服务返回的日期或采集类型与查询条件不一致。")
    return report
