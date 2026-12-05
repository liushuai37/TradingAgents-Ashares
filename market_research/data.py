"""Validated, content-addressed daily inputs for deterministic research models."""

import argparse
import csv
import hashlib
import json
import os
import re
import tempfile
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation, localcontext
from pathlib import Path

from .storage import publish_new
from .instruments import exchange_for
from .tushare import FIELDS, SUSPEND_FIELDS, fetch_tables

SCHEMA = "ashares-daily-hfq/1"
SHANGHAI = timezone(timedelta(hours=8))


@dataclass(frozen=True, slots=True)
class Bar:
    date: str
    open: Decimal
    high: Decimal
    low: Decimal
    close: Decimal
    raw_open: Decimal
    raw_high: Decimal
    raw_low: Decimal
    raw_close: Decimal
    factor: Decimal
    volume: Decimal  # Tushare daily.vol, in lots (手).


@dataclass(frozen=True)
class Snapshot:
    bars: tuple[Bar, ...]
    metadata: dict


def cutoff(now=None):
    """Latest calendar date whose Shanghai regular trading session can be complete."""
    local = (now or datetime.now(SHANGHAI)).astimezone(SHANGHAI)
    return local.date() if local.time() >= time(15) else local.date() - timedelta(days=1)


def _day(value):
    value = str(value)
    if re.fullmatch(r"[0-9]{8}", value):
        value = f"{value[:4]}-{value[4:6]}-{value[6:]}"
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        raise ValueError("invalid calendar date")
    return date.fromisoformat(value)


def _number(value, field, *, allow_zero=False):
    try:
        number = Decimal(str(value))
    except InvalidOperation:
        raise ValueError(f"invalid {field}") from None
    if (not number.is_finite() or number < 0 or (not allow_zero and number == 0)
            or len(number.as_tuple().digits) > 24 or abs(number.as_tuple().exponent) > 24):
        raise ValueError(f"invalid {field}")
    return number


def _by_day(rows, key, scope, start, end):
    indexed = {}
    for row in rows:
        if not isinstance(row, dict) or any(row.get(k) != v for k, v in scope.items()):
            raise ValueError("unexpected instrument or exchange")
        day = _day(row.get(key))
        if not start <= day <= end:
            raise ValueError(f"{day} outside requested date range")
        if day in indexed:
            raise ValueError(f"duplicate {key} {day}")
        indexed[day] = row
    return indexed


def _canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def _validated(payload):
    if payload["schema"] != SCHEMA:
        raise ValueError("unsupported snapshot schema")
    symbol = payload["symbol"]
    exchange = exchange_for(symbol)
    start, end = _day(payload["start"]), _day(payload["end"])
    if not start <= end <= cutoff():
        raise ValueError("inverted or incomplete date range")
    tables = payload["tables"]
    daily = _by_day(tables["daily"], "trade_date", {"ts_code": symbol}, start, end)
    factors = _by_day(tables["adj_factor"], "trade_date", {"ts_code": symbol}, start, end)
    calendar = _by_day(tables["trade_cal"], "cal_date", {"exchange": exchange}, start, end)
    if len(calendar) != (end - start).days + 1:
        raise ValueError("calendar lacks dates; supply every calendar day including closures")
    if any(str(row.get("is_open")) not in ("0", "1") for row in calendar.values()):
        raise ValueError("invalid calendar is_open flag")
    sessions = {d for d, row in calendar.items() if str(row["is_open"]) == "1"}
    if not daily or daily.keys() - sessions or factors.keys() - sessions:
        raise ValueError("empty prices or quote/factor outside an open session")
    if missing := sorted(daily.keys() - factors.keys()):
        raise ValueError(f"missing adjustment factor on {missing[0]}")
    multipliers = {d: _number(row.get("adj_factor"), "adj_factor") for d, row in factors.items()}
    bars = []
    with localcontext() as context:
        context.prec = 48
        for day, row in sorted(daily.items()):
            raw = [_number(row.get(field), field) for field in ("open", "high", "low", "close")]
            opening, high, low, closing = raw
            if not low <= min(opening, closing) <= max(opening, closing) <= high:
                raise ValueError(f"inconsistent OHLC at {day}")
            factor = multipliers[day]
            adjusted = [v * factor for v in raw]
            volume = _number(row.get("vol"), "vol", allow_zero=True)
            bars.append(Bar(day.isoformat(), *adjusted, *raw, factor, volume))
    absent = sessions - daily.keys()
    suspensions = {}
    for row in tables.get("suspend_d", []):
        if row["ts_code"] != symbol or row["suspend_type"] not in ("S", "R"):
            raise ValueError("invalid suspension record")
        day = _day(row["trade_date"])
        if not start <= day <= end:
            raise ValueError("suspension record outside requested range")
        suspensions.setdefault(day, set()).add((row["suspend_type"], row["suspend_timing"]))
    full_day = {d for d, events in suspensions.items() if events == {("S", "")}}
    missing_sessions = [d.isoformat() for d in sorted(absent - full_day)]
    meta = {
        "schema": SCHEMA, "symbol": symbol, "source": payload["source"],
        "data_version": hashlib.sha256(_canonical(payload)).hexdigest(),
        "sampling_period": "1d", "timezone": "Asia/Shanghai", "currency": "CNY",
        "adjustment": "hfq:raw*adj_factor", "volume_unit": "lot",
        "requested_start": start.isoformat(), "requested_end": end.isoformat(),
        "actual_start": bars[0].date, "actual_end": bars[-1].date,
        "t1": max(sessions).isoformat(), "missing_sessions": missing_sessions,
        "suspended_sessions": [d.isoformat() for d in sorted(absent & full_day)],
        "suspension_quote_conflicts": [d.isoformat() for d in sorted(full_day & daily.keys())],
        "calendar_open_count": len(sessions),
        "coverage": "open_sessions_unresolved" if missing_sessions else "complete",
    }
    return Snapshot(tuple(bars), meta)


def write_snapshot(path, symbol, start, end, source, tables, *, market_data_version=None):
    """Validate then atomically publish a version with the source tables embedded."""
    if not source or len(source) > 120:
        raise ValueError("provide a short source identifier")
    normalized = {}
    for api, fields in FIELDS.items():
        key = "cal_date" if api == "trade_cal" else "trade_date"
        # Text columns preserve the decimal representations delivered by the provider.
        normalized[api] = sorted(({k: str(row[k]) for k in fields} for row in tables[api]),
                                 key=lambda row: row[key])
    if "suspend_d" in tables:
        normalized["suspend_d"] = sorted(
            ({k: "" if row[k] is None else str(row[k]) for k in SUSPEND_FIELDS} for row in tables["suspend_d"]),
            key=lambda r: (r["trade_date"], r["suspend_type"], r["suspend_timing"]),
        )
    payload = {"schema": SCHEMA, "symbol": symbol, "start": start.isoformat(),
               "end": end.isoformat(), "source": source, "tables": normalized}
    snapshot = _validated(payload)
    envelope = {"retrieved_at": datetime.now(UTC).isoformat(),
                "data_version": snapshot.metadata["data_version"], "payload": payload}
    if market_data_version is not None:
        envelope["market_data_version"] = market_data_version
        snapshot.metadata["market_data_version"] = market_data_version
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        tmp_path = Path(tmp.name)
    try:
        tmp_path.write_bytes(_canonical(envelope))
        # Atomic create, including when a second publisher targets the same path.
        publish_new(tmp_path, path)
    finally:
        tmp_path.unlink(missing_ok=True)
    snapshot.metadata["snapshot_created_at"] = envelope["retrieved_at"]
    return snapshot


def load_snapshot(path):
    envelope = json.loads(Path(path).read_bytes())
    snapshot = _validated(envelope["payload"])
    if snapshot.metadata["data_version"] != envelope["data_version"]:
        raise ValueError("snapshot checksum mismatch")
    if "market_data_version" in envelope:
        snapshot.metadata["market_data_version"] = envelope["market_data_version"]
    snapshot.metadata["snapshot_created_at"] = envelope["retrieved_at"]
    if "research_published_at" in envelope:
        fetched = datetime.fromisoformat(envelope["retrieved_at"])
        published = datetime.fromisoformat(envelope["research_published_at"])
        if fetched.utcoffset() is None or published.utcoffset() is None or published < fetched:
            raise ValueError("invalid research publication time")
        snapshot.metadata["snapshot_fetched_at"] = envelope["retrieved_at"]
        snapshot.metadata["snapshot_created_at"] = envelope["research_published_at"]
    return snapshot


def _csv_tables(folder):
    tables = {}
    columns = dict(FIELDS)
    if (Path(folder) / "suspend_d.csv").exists():
        columns["suspend_d"] = SUSPEND_FIELDS
    for api, fields in columns.items():
        with (Path(folder) / f"{api}.csv").open(encoding="utf-8-sig", newline="") as stream:
            reader = csv.DictReader(stream)
            if not reader.fieldnames or not set(fields).issubset(reader.fieldnames) or len(reader.fieldnames) != len(set(reader.fieldnames)):
                raise ValueError(f"{api}.csv missing or duplicate columns")
            tables[api] = list(reader)
    return tables


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    commands = cli.add_subparsers(dest="command", required=True)
    fetch = commands.add_parser("fetch", help="read published tables from MARKET_DATA_URL or a Tushare-compatible endpoint")
    fetch.add_argument("--source", help="provider name; shared-service exports retain their recorded source")
    fetch.add_argument("--check-suspensions", action="store_true", help="include suspend_d evidence in the snapshot")
    imp = commands.add_parser("import", help="import daily.csv, adj_factor.csv and trade_cal.csv")
    imp.add_argument("--directory", required=True)
    imp.add_argument("--source", required=True)
    for sub in (fetch, imp):
        sub.add_argument("--symbol", default="601398.SH")
        sub.add_argument("--start", type=_day, default=date(2006, 10, 27))
        sub.add_argument("--end", type=_day, default=cutoff())
        sub.add_argument("--output", required=True)
    args = cli.parse_args()
    if not args.start <= args.end <= cutoff():
        cli.exit(2, "invalid date range or incomplete session\n")
    try:
        source = args.source
        market_version = None
        if args.command == "import":
            tables = _csv_tables(args.directory)
        elif service_url := os.environ.get("MARKET_DATA_URL"):
            from .shared_market import read_source_tables
            recorded, tables, market_version = read_source_tables(
                service_url, args.symbol, args.start, args.end, check_suspensions=args.check_suspensions)
            if source and source != recorded:
                raise ValueError("--source differs from the published market source")
            source = recorded
        else:
            source = source or "tushare-pro"
            tables = fetch_tables(args.symbol, args.start, args.end, check_suspensions=args.check_suspensions)
        snapshot = write_snapshot(args.output, args.symbol, args.start, args.end, source, tables,
                                  market_data_version=market_version)
    except (ValueError, KeyError, OSError) as exc:
        cli.exit(2, f"{exc}\n")
    print(json.dumps({"bars": len(snapshot.bars), **snapshot.metadata}, ensure_ascii=False))


if __name__ == "__main__":
    main()
