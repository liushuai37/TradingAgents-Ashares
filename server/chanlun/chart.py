"""Project engine coordinates for the K-line renderer without changing endpoints or confirmation."""
from datetime import datetime, timedelta, timezone

SHANGHAI = timezone(timedelta(hours=8))
GROUPS = {"merged_bars": "合并 K 线", "fractals": "分型", "strokes": "笔", "segments": "线段",
          "centers": "中枢", "relations": "中枢关系", "moves": "走势", "divergences": "背驰", "signals": "买卖点"}
SIGNALS = {"B1": "一买", "S1": "一卖", "B2": "二买", "S2": "二卖", "B3": "三买", "S3": "三卖"}


def _date(value):
    if value is None:
        return None
    instant = datetime.fromisoformat(value) if isinstance(value, str) else value
    return instant.astimezone(SHANGHAI).date().isoformat()


def _point(time, price):
    return {"date": _date(time), "price": float(price)}


def chart_layers(snapshot):
    result = []
    for source, name in {**GROUPS, "stroke_centers": "笔级中枢", "stroke_moves": "笔级走势"}.items():
        group = source.removeprefix("stroke_")
        for row in snapshot.get(source, []):
            label = name
            end = row["endpoint_at"]
            start = row.get("start_at")
            kind, points = "point", []
            if group in ("centers", "merged_bars"):
                kind = "zone"
                low, high = ("zd", "zg") if group == "centers" else ("low", "high")
                points = [_point(start, row[low]), _point(row.get("end_at", end), row[high])]
            elif group == "relations":
                label = {"separated_up": "中枢向上分离", "separated_down": "中枢向下分离",
                         "expansion_candidate": "中枢扩张候选"}.get(row["kind"], name)
            elif group in ("strokes", "segments", "moves"):
                kind = "line"
                if row.get("start_price") is not None and row.get("end_price") is not None:
                    points = [_point(start, row["start_price"]), _point(end, row["end_price"])]
                elif row.get("display_price") is not None:
                    points = [_point(start, row["display_price"]), _point(end, row["display_price"])]
                label = {"up": "上行", "down": "下行"}.get(row.get("direction"), "") + name
            else:
                if group == "fractals":
                    label = "顶分型" if row["kind"] == "top" else "底分型"
                elif group == "signals":
                    label = SIGNALS.get(row["kind"], row["kind"])
                elif group == "divergences":
                    label = "盘整背驰" if "consolidation" in row.get("kind", "") else "趋势背驰"
                if row.get("price") is not None:
                    points = [_point(end, row["price"])]
            result.append({
                "id": row["id"], "group": group, "kind": kind, "label": label, "points": points,
                "status": row["status"], "level": row.get("structural_level", 0),
                "endpointAt": _date(end), "confirmedAt": _date(row.get("confirmed_at")),
                "revisionAvailableAt": _date(row.get("revision_available_at")),
                "availableAt": _date(row.get("available_at")), "revision": row.get("revision", 1),
                "ruleIds": row.get("rule_ids", []), "parentIds": row.get("parent_ids", []),
                "evidenceIds": row.get("evidence_ids", []), "invalidation": row.get("invalidation"),
                "nestedIds": [entry["id"] for entry in row.get("nested_evidence", [])],
                "basis": {k: str(row[k]) for k in ("zd", "zg", "dd", "gg", "boundary_case",
                         "quality", "reference_area", "terminal_area", "area_ratio", "seed_type",
                         "kind", "type", "phase", "reason", "basis", "monitor_status") if row.get(k) is not None},
            })
    return result
