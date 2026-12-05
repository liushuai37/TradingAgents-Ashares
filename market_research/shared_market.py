"""Read the original daily tables at one committed Java market-service watermark."""

import json
import os
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, build_opener

from .tushare import FIELDS, SUSPEND_FIELDS, _NoRedirect


def read_source_tables(url, symbol, start, end, *, check_suspensions=False, data_version=None):
    parts = urlsplit(url)
    if parts.scheme not in {"http", "https"} or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("MARKET_DATA_URL must be an HTTP service base URL")
    endpoint = url.rstrip("/") + "/v1/market/daily-bars"
    headers = {"Accept": "application/json"}
    if token := os.environ.get("MARKET_READ_TOKEN", "").strip():
        headers["Authorization"] = "Bearer " + token
    tables = {}
    fields_by_part = dict(FIELDS)
    if check_suspensions:
        fields_by_part["suspend_d"] = SUSPEND_FIELDS
    version, source = data_version, None
    opener = build_opener(_NoRedirect())
    for part, fields in fields_by_part.items():
        params = {"symbols": symbol, "from": start.isoformat(), "to": end.isoformat(),
                  "projection": "source-tables-v1", "part": part, "pageSize": "1000"}
        rows = []
        seen = set()
        while True:
            if version is not None:
                params["dataVersion"] = version
            request = Request(endpoint + "?" + urlencode(params), headers=headers)
            with opener.open(request, timeout=45) as response:
                raw = response.read(8 * 1024 * 1024 + 1)
            if len(raw) > 8 * 1024 * 1024:
                raise ValueError("market service page exceeded its byte limit")
            page = json.loads(raw)
            current = page.get("dataVersion")
            if not isinstance(current, str) or not current or version is not None and current != version:
                raise ValueError("market service changed dataVersion during export")
            version = current
            items = page.get("rows")
            if not isinstance(items, list) or len(items) > 1000:
                raise ValueError("invalid market service page")
            if items:
                origin = page.get("source")
                if not isinstance(origin, str) or not origin or source is not None and origin != source:
                    raise ValueError("market service export requires a single identifiable source")
                source = origin
            for row in items:
                if not isinstance(row, dict) or not all(field in row for field in fields):
                    raise ValueError(f"invalid market service {part} row")
                rows.append({field: row[field] for field in fields})
            cursor = page.get("nextCursor")
            if cursor is None:
                break
            if not isinstance(cursor, str) or not cursor or cursor in seen:
                raise ValueError("invalid market service pagination")
            seen.add(cursor)
            params["cursor"] = cursor
        tables[part] = rows
    if not source:
        raise ValueError("no source tables published for this stock and date range")
    return source, tables, version
