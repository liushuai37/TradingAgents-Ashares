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
