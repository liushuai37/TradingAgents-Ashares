"""Convert the workbench's frozen OHLC evidence into a versioned daily snapshot."""
import hashlib
import json
from datetime import date, datetime, time, timedelta, timezone
from decimal import Decimal, InvalidOperation

from . import Bar, RULE_VERSION, analyze
from .rules import RULES
from market_research import geometry, morphology

SHANGHAI = timezone(timedelta(hours=8))


def _json_value(value):
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, Decimal):
        return str(value)
    raise TypeError(f"Unsupported snapshot field: {type(value).__name__}")


def snapshot_inputs(series: dict, day: date, captured_at: datetime | None = None):
    cutoff = datetime.combine(day, time.max, SHANGHAI)
    if series.get("capturedAt"):
        captured = datetime.fromisoformat(series["capturedAt"].replace("Z", "+00:00"))
        if captured.utcoffset() is None:
            raise ValueError("采集时间需要带时区。")
        captured_at = min(captured, captured_at) if captured_at is not None else captured
    bars = []
    for row in series["bars"]:
        ts = datetime.combine(date.fromisoformat(row["date"]), time(15), SHANGHAI)
        if ts > cutoff or (captured_at is not None and ts > captured_at):
            continue
        raw_id = f'{series["evidence"]}/{row["date"]}'
        try:
            prices = {key: Decimal(str(row.get(key))) for key in ("open", "high", "low", "close")}
        except InvalidOperation as exc:
            raise ValueError(f"{raw_id} 缺少有效 OHLC，请核对原始行情证据。") from exc
        bars.append(Bar(id=raw_id, ts=ts, available_at=ts, **prices))
    # Match the original request_hash(series, None) for previously frozen evidence.
    body = json.dumps([None, series], ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return bars, dict(symbol=series["symbol"], period="1d", price_basis=series.get("priceBasis"),
                      as_of=cutoff, data_version=hashlib.sha256(body.encode()).hexdigest())


def daily_snapshot(series: dict, day: date, captured_at: datetime | None = None, *, rule_version=RULE_VERSION) -> dict:
    bars, context = snapshot_inputs(series, day, captured_at)
    result = analyze(bars, **context, rule_version=rule_version)
    references = dict(RULES)
    if rule_version == RULE_VERSION:
        for key, title, source in (
                (geometry.RULE_VERSION, "全市场包含、分型、笔及线段", "market_research/geometry.py"),
                (morphology.RULE_VERSION, "基于线段的递归结构", "market_research/morphology.py"),
                (morphology.STROKE_STRUCTURE_VERSION, "笔级中枢与走势", "market_research/morphology.py")):
            references[key] = dict(id=key, title=title, source=source, lessons="", review="全市场监控计算规则")
    result.update(evidence_ids=[series["evidence"]], source=series.get("source"),
                  rule_references=references,
                  availability_basis="冻结日线按上海交易日 15:00 收盘回放，原始快照未提供逐条供应商发布时间。")
    return json.loads(json.dumps(result, ensure_ascii=False, default=_json_value, allow_nan=False))
