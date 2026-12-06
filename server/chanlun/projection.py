"""Freeze a library snapshot in the research workflow's versioned evidence format."""
from .chart import chart_layers


def method_result(snapshot):
    evidence = snapshot["evidence_ids"]
    overlays = [
        {key: row[key] for key in ("id", "kind", "label", "points")} | {
            "evidenceIds": evidence,
            "confirmedAt": max(row["confirmedAt"], row["revisionAvailableAt"] or row["confirmedAt"])}
        for row in chart_layers(snapshot)
        if row["status"] == "confirmed" and row["points"] and row["group"] in
        ("fractals", "strokes", "segments", "centers", "divergences", "signals")
    ]
    names = {"B1": "一类买点", "S1": "一类卖点", "B2": "二类买点",
             "S2": "二类卖点", "B3": "三类买点", "S3": "三类卖点"}
    signals = [
        {"id": row["id"], "label": names[row["kind"]], "date": row["endpoint_at"][:10],
         "confirmedAt": row["confirmed_at"][:10], "invalidation": row["invalidation"],
         "direction": "bullish" if row["kind"].startswith("B") else "bearish", "evidenceIds": evidence}
        for row in snapshot["signals"] if row["status"] == "confirmed" and row["confirmed_at"]
    ]
    date = snapshot["as_of"][:10]
    kinds = (("fractals", "分型"), ("strokes", "笔"), ("segments", "线段"),
             ("centers", "中枢"), ("moves", "走势"), ("divergences", "背驰"), ("signals", "买卖点"))
    if "stroke_centers" in snapshot:
        kinds += (("stroke_centers", "笔级中枢"), ("stroke_moves", "笔级走势"))
    counts = {key: {status: sum(row["status"] == status for row in snapshot[key])
                    for status in ("confirmed", "candidate")} for key, _ in kinds}
    text = "、".join(f"{counts[key]['confirmed']} 个{label}" for key, label in kinds)
    notes = [
        f"规则 {snapshot['rule_version']}；交易日级别 {snapshot['period']}；价格口径 {snapshot['price_basis']}。",
        "候选结构按可见时间进入快照，确认后才列为已确认。级别、证据和失效条件见结构详情。",
        "资料 02–05 为编辑衍生规则，争议定义与原著人工图例的复核状态见规则出处。",
        *(snapshot.get("warnings") or []),
    ]
    if snapshot["coverage"]["macd"] == "insufficient_history":
        notes.append("MACD 柱的预热需要 34 根已收盘日线；本次可见样本未满足。")
    if "stroke_centers" in snapshot:
        notes.append(f"全市场监控规则：{len(snapshot['stroke_centers'])} 个笔级中枢，"
                     f"{counts['stroke_moves']['candidate']} 个形成中的笔级走势。走势横线标记观察区间，"
                     "纵向位置取末个中枢上界。背驰和买卖点按线段级证据核对。")
    elif not snapshot["centers"]:
        notes.append("目前的同级已完成构件不足以形成中枢，走势级别及其背驰和买卖点仍缺少依据。")
    if snapshot.get("validation", {}).get("original_chart_review") == "awaiting_double_annotation":
        notes.append("笔采用工程口径，线段及以上级别为实验性结构，原著图例尚待人工双人标注核验。")
    return {"method": "chan-theory", "version": "2.0.0", "symbol": snapshot["symbol"], "asOf": date,
            "period": "1d", "priceBasis": snapshot["price_basis"], "evidenceIds": evidence,
            "summary": f"截至 {date}，{snapshot['bar_count']} 根已收盘日线。已确认 {text}。",
            "notes": notes, "signals": signals, "overlays": overlays,
            "details": {"rule_version": snapshot["rule_version"], "data_version": snapshot["data_version"],
                        "counts": counts, "coverage": snapshot["coverage"], "snapshot": snapshot}}
