"""Compare a frozen original-chart case with two separately supplied human annotations."""
import argparse
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
from hashlib import sha256
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server.chanlun.domain import Bar
from server.chanlun.engine import SUPPORTED_RULE_VERSIONS, analyze

GROUPS = ("strokes", "segments")


def instant(value):
    time = value if isinstance(value, datetime) else datetime.fromisoformat(value)
    if time.utcoffset() is None:
        raise ValueError("标注和行情时间都必须带时区")
    return time.astimezone(timezone.utc)


def row_map(rows, until):
    """One declared stroke/segment per start anchor per observation time."""
    result = {}
    for row in rows:
        group, status = row["group"], row["status"]
        if group not in GROUPS or status not in ("candidate", "confirmed"):
            raise ValueError("需要笔/线段及 candidate/confirmed 状态")
        if (row["direction"] not in ("up", "down") or not isinstance(row["rule_ids"], list)
                or not row["rule_ids"] or not all(isinstance(r, str) and r.strip() for r in row["rule_ids"])):
            raise ValueError("每项标注须指明方向和规则列表")
        times = {k: instant(row[k]) for k in ("start_at", "endpoint_at", "available_at", "revision_available_at")}
        confirmed = instant(row["confirmed_at"]) if row["confirmed_at"] is not None else None
        if (status == "confirmed") != (confirmed is not None):
            raise ValueError("确认时间与状态冲突")
        if (times["start_at"] >= times["endpoint_at"] or times["revision_available_at"] > until
                or times["revision_available_at"] < max(times["available_at"], times["endpoint_at"])
                or confirmed and not max(times["endpoint_at"], times["available_at"]) <= confirmed <= times["revision_available_at"]):
            raise ValueError("结构端点或可见时间超出该次标注范围")
        normalized = {k: v.isoformat() for k, v in times.items()}
        normalized.update(group=group, status=status, direction=row["direction"], rule_ids=sorted(set(row["rule_ids"])),
                          confirmed_at=confirmed.isoformat() if confirmed else None)
        for field in ("start_price", "end_price"):
            price = Decimal(str(row[field]))
            if not price.is_finite() or price <= 0:
                raise ValueError("端点价格无效")
            digits = format(price, "f")
            normalized[field] = digits.rstrip("0").rstrip(".") if "." in digits else digits
        if group == "segments":
            case = row["boundary_case"]
            if case not in (None, 1, 2) or status == "confirmed" and case is None:
                raise ValueError("已确认线段须标明第一或第二种分界")
            normalized["boundary_case"] = case
        key = (group, normalized["start_at"])
        if key in result:
            raise ValueError(f"重复的结构起点 {key}")
        result[key] = normalized
    return result


def compare(left, right, actual):
    """Agreed absence also matters. Disputed anchors never enter the mismatch count."""
    disputed, mismatches = [], []
    agreed = 0
    for key in sorted(left.keys() | right.keys() | actual.keys()):
        a, b, engine = left.get(key), right.get(key), actual.get(key)
        if a != b:
            disputed.append({"group": key[0], "start_at": key[1], "review_a": a, "review_b": b})
        else:
            agreed += int(a is not None)
            if engine != a:
                mismatches.append({"group": key[0], "start_at": key[1], "expected": a, "actual": engine})
    return {"agreed_structures": agreed, "disputed": disputed, "mismatches": mismatches}


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def annotation(path, case, times):
    review = read_json(path)
    if any(review.get(k) != case[k] for k in ("case_id", "raw_data_hash", "rule_version")):
        raise ValueError(f"{path.name} 的案例、行情哈希或规则版本不一致")
    if set(review["complete_for"]) != set(GROUPS) or not review["reviewer"].strip():
        raise ValueError("每位标注人须署名，逐观察时点完整核对笔与线段")
    labeled = {}
    for frame in review["checkpoints"]:
        at = instant(frame["as_of"])
        if at in labeled:
            raise ValueError(f"{path.name} 含重复观察时点")
        labeled[at] = row_map(frame["structures"], at)
    if set(labeled) != set(times):
        raise ValueError(f"{path.name} 的观察时点与案例不一致")
    return review["reviewer"].strip(), labeled


def validate(path):
    case = read_json(path)
    base = {"case_id": case["case_id"], "source_lesson": case["source_lesson"], "source_url": case["source_url"]}
    required = ("source_lesson", "source_url", "figure", "instrument", "period", "adjustment",
                "bars_file", "raw_data_hash", "rule_version", "checkpoints")
    missing = [k for k in required if not case.get(k)]
    if case.get("rule_version") and case["rule_version"] not in SUPPORTED_RULE_VERSIONS:
        raise ValueError("当前引擎版本与案例声明不一致")
    files = case.get("annotations", [])
    if len(files) < 2 or missing:
        return {**base, "status": "awaiting_manual_annotation", "missing_fields": missing,
                "annotation_files": len(files)}
    paths = [(path.parent / f).resolve() for f in files]
    if len(paths) != 2 or paths[0] == paths[1]:
        raise ValueError("需提供两份分别保存的独立人工标注")
    raw_bytes = (path.parent / case["bars_file"]).read_bytes()
    if sha256(raw_bytes).hexdigest() != case["raw_data_hash"]:
        raise ValueError("冻结行情文件 SHA-256 不符")
    bars = [Bar(r["id"], instant(r["ts"]), instant(r["available_at"]),
                *(Decimal(str(r[k])) for k in ("low", "high", "open", "close")))
            for r in json.loads(raw_bytes.decode("utf-8-sig"))]
    times = [instant(t) for t in case["checkpoints"]]
    if not bars or len(set(times)) != len(times) or min(times) < min(r.available_at for r in bars):
        raise ValueError("需要非空冻结行情及覆盖范围内的不重复观察时点")
    (a, left), (b, right) = [annotation(f, case, times) for f in paths]
    if a.casefold() == b.casefold():
        raise ValueError("两份标注的标注人相同")
    frames = []
    for at in sorted(times):
        snap = analyze(bars, symbol=case["instrument"], period=case["period"], price_basis=case["adjustment"],
                       data_version=case["raw_data_hash"], as_of=at, rule_version=case["rule_version"])
        actual = row_map(({**r, "group": k} for k in GROUPS for r in snap[k]), at)
        frames.append({"as_of": at.isoformat(), **compare(left[at], right[at], actual)})
    disputed = any(f["disputed"] for f in frames)
    mismatched = any(f["mismatches"] for f in frames)
    status = "disputed" if disputed else "mismatch" if mismatched else "matched"
    return {**base, "status": status, "rule_version": case["rule_version"], "raw_data_hash": case["raw_data_hash"],
            "reviewers": [a, b], "checkpoints": frames}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("case", type=Path)
    try:
        result = validate(parser.parse_args().case)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        sys.exit(0 if result["status"] == "matched" else 1)
    except (OSError, KeyError, TypeError, ValueError, InvalidOperation) as exc:
        parser.exit(2, f"原图输入无效：{exc}\n")
