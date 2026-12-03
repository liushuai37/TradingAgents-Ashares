"""Read the three Tushare Pro tables needed for a reproducible daily snapshot."""

import json
import os
import time
from datetime import date, timedelta
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

FIELDS = {
    "daily": ("ts_code", "trade_date", "open", "high", "low", "close", "vol"),
    "adj_factor": ("ts_code", "trade_date", "adj_factor"),
    "trade_cal": ("exchange", "cal_date", "is_open"),
}
SUSPEND_FIELDS = ("ts_code", "trade_date", "suspend_timing", "suspend_type")


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class _Transient(ValueError):
    pass


def request_table(api, params, fields, url, token):
    payload = {"api_name": api, "params": params, "fields": ",".join(fields), "token": token}
    request = Request(url, data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"})
    try:
        with build_opener(_NoRedirect()).open(request, timeout=40) as response:
            result = json.load(response, parse_float=str)
    except HTTPError as exc:
        error = _Transient if exc.code in (429, 500, 502, 503, 504) else ValueError
        raise error(f"{api}: HTTP {exc.code}") from None
    except (HTTPException, URLError, TimeoutError, OSError, ValueError):
        raise _Transient(f"{api}: transport or JSON error") from None
    if not isinstance(result, dict) or result.get("code") != 0:
        # A compatible provider may echo the request or credentials in its error text.
        code = result.get("code") if isinstance(result, dict) else None
        error = _Transient if code in (429, 500, 502, 503, 504) else ValueError
        raise error(f"{api}: provider rejected query (code {code if type(code) is int else 'unknown'})")
    table = result.get("data")
    if not isinstance(table, dict) or not isinstance(table.get("items"), list):
        raise ValueError(f"{api}: invalid result table")
    names = table.get("fields")
    if not isinstance(names, list) or len(names) != len(fields) or set(names) != set(fields):
        raise ValueError(f"{api}: unexpected result columns")
    if table.get("has_more"):
        raise ValueError(f"{api}: truncated response")
    rows = []
    for row in table["items"]:
        if not isinstance(row, list) or len(row) != len(fields):
            raise ValueError(f"{api}: malformed row")
        rows.append(dict(zip(names, row, strict=True)))
    return rows


def fetch_tables(symbol: str, start: date, end: date, *, check_suspensions=False):
    """Chunk well below the single-table limit and reject credential redirects."""
    token = os.environ.get("TUSHARE_TOKEN", "").strip()
    if not token:
        raise ValueError("TUSHARE_TOKEN is required")
    url = os.environ.get("TUSHARE_BASE_URL") or "https://api.tushare.pro"
    parts = urlsplit(url)
    if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("TUSHARE_BASE_URL must be an HTTPS endpoint URL")
    exchange = {"SH": "SSE", "SZ": "SZSE"}.get(symbol.split(".")[-1])
    if not exchange or start > end:
        raise ValueError("invalid symbol exchange or date range")
    tables = {api: [] for api in FIELDS}
    cursor = start
    while cursor <= end:
        stop = min(cursor + timedelta(days=119), end)
        window = {"start_date": cursor.strftime("%Y%m%d"), "end_date": stop.strftime("%Y%m%d")}
        for api, fields in FIELDS.items():
            selector = {"exchange": exchange} if api == "trade_cal" else {"ts_code": symbol}
            for attempt in range(3):
                try:
                    rows = request_table(api, {**selector, **window}, fields, url, token)
                    break
                except _Transient:
                    if attempt == 2:
                        raise
                    time.sleep(2 ** attempt)
            tables[api].extend(rows)
        cursor = stop + timedelta(days=1)
    if check_suspensions:
        params = {"ts_code": symbol, "start_date": start.strftime("%Y%m%d"), "end_date": end.strftime("%Y%m%d")}
        tables["suspend_d"] = request_table("suspend_d", params, SUSPEND_FIELDS, url, token)
    return tables
