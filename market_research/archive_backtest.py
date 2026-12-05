"""Event study on immutable Chan replay deltas and their validated original daily prices."""
from bisect import bisect_right
from collections import Counter
from contextlib import closing
import hashlib
import json
from statistics import mean

from . import geometry, morphology
from .data import load_snapshot
from .experiment import calculate, encode
from .frameworks.archives import archived_runs, connect, describe

VERSION = "confirmed-stroke-forward-returns/1"


def _digest(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _identity(row):
    return {key: row.get(key) for key in ("id", "direction", "start", "end", "start_price", "end_price", "confirmed_at")}


def _confirmations(db, first, last, checkpoints):
    confirmed, signals, checks = {}, [], {}
    # Apply the documented replay baseline and all changes that precede the requested window.
    query = "SELECT day, json_extract(delta, '$.strokes') FROM replay WHERE day<=? ORDER BY day"
    for index, (day, raw) in enumerate(db.execute(query, (last,))):
        change = json.loads(raw)
        for key in change["remove"]:
            confirmed.pop(key, None)
        for row in change["put"]:
            key = row["id"]
            if row.get("status") != "confirmed":
                confirmed.pop(key, None)
                continue
            if row["end"] > day or not row.get("confirmed_at") or row["confirmed_at"] > day:
                raise ValueError("归档包含超出观察日的已确认笔。")
            if key not in confirmed and index and first <= day:
                signals.append({"observationDate":day, **_identity(row)})
            confirmed[key] = _identity(row)
        if day in checkpoints:
            checks[day] = dict(confirmed)
    return signals, checks


def _outcomes(signals, open_days, bars, through, horizon):
    results = []
    for signal in signals:
        day = signal["observationDate"]
        target = bisect_right(open_days, day) + horizon - 1
        row = {**signal, "status":"pending", "outcomeDate":None, "rawReturnPct":None, "adjustedReturnPct":None}
        if target < len(open_days) and open_days[target] <= through:
            outcome = open_days[target]
            row.update(status="missing", outcomeDate=outcome)
            a, b = bars.get(day), bars.get(outcome)
            if a and b:
                row.update(status="observed", rawReturnPct=float((b.raw_close/a.raw_close - 1)*100),
                           adjustedReturnPct=float((b.close/a.close - 1)*100))
        results.append(row)
    return results


def validate_archive(run_id, first, last, through, horizon):
    if horizon not in (1, 5, 20) or not first <= last <= through:
        raise ValueError("请选择先后有序的信号区间、验证截止日及支持的交易日数。")
    archive = next((a for a in archived_runs() if a.entry["runId"] == run_id), None)
    if not archive:
        raise KeyError("找不到该实验归档。")
    manifest = archive.manifest
    if (manifest["geometry_version"], manifest["morphology_version"]) != (geometry.RULE_VERSION, morphology.RULE_VERSION):
        raise ValueError("当前实现不能复算该归档的规则版本。")
    path = (archive.path.parent / "snapshot.json").resolve()
    if not path.is_relative_to(archive.path.parent.resolve()) or not path.is_file():
        raise KeyError("归档缺少用于独立复算的原始日线快照。")
    prices = load_snapshot(path)
    if (prices.metadata["data_version"] != archive.entry["snapshotId"] or prices.metadata["symbol"] != archive.entry["symbol"]
            or prices.metadata["snapshot_created_at"] != manifest["data"].get("snapshot_created_at")):
        raise ValueError("行情原件与实验标识不符。")
    with closing(connect(archive.path)) as db:
        db.execute("BEGIN")
        if describe(db.execute("SELECT json FROM manifest LIMIT 1").fetchone()[0])["runId"] != run_id:
            raise ValueError("实验已发生变更，请重新选择。")
        saved = [r[0] for r in db.execute("SELECT day FROM replay WHERE day<=? ORDER BY day", (last,))]
        window = [day for day in saved if first <= day]
        if not window or first < saved[0] or through > archive.entry["asOf"]:
            raise ValueError("所选区间超出该归档可逐日回放的日期。")
        checkpoints = sorted({window[0],window[-1]})
        signals, checks = _confirmations(db, first, last, checkpoints)
    bars = {b.date:b for b in prices.bars if b.date <= through}
    audit = []
    t0 = manifest["experiments"]["A"]["actual_start"]
    for day in checkpoints:
        prefix = [geometry.PriceBar(b.date, b.high, b.low) for b in bars.values() if t0 <= b.date <= day]
        rebuilt = {r["id"]:_identity(r) for r in json.loads(encode(calculate(prefix)))["strokes"] if r["status"]=="confirmed"}
        if rebuilt != checks[day]:
            raise ValueError(f"{day} 的归档确认笔与同一行情前缀的独立复算不同。")
        audit.append({"date":day, "inputBars":len(prefix), "confirmedStrokes":len(rebuilt), "digest":_digest(rebuilt)})
    market_days = sorted(set(bars) | {d for d in prices.metadata["missing_sessions"] + prices.metadata["suspended_sessions"] if d <= through})
    results = _outcomes(signals, market_days, bars, through, horizon)
    counts = Counter(r["status"] for r in results)
    returns = [r["adjustedReturnPct"] for r in results if r["status"]=="observed"]
    report = {"version":VERSION, "runId":run_id, "symbol":archive.entry["symbol"], "t0":t0,
              "ruleVersion":manifest["geometry_version"], "dataVersion":prices.metadata["data_version"],
              "retrievedAt":prices.metadata["snapshot_created_at"], "availability":"historical-reconstruction",
              "from":first, "to":last, "observedThrough":through, "horizon":horizon, "audit":audit, "signals":results,
              "counts":{name:counts[name] for name in ("observed","pending","missing")},
              "meanAdjustedReturnPct":mean(returns) if returns else None}
    return {**report, "resultId":_digest(report)}
