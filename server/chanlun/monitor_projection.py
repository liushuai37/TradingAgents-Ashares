"""Adapt the market monitor's canonical objects to research evidence and chart coordinates."""

from datetime import UTC, timedelta, timezone
from decimal import Decimal

from market_research import geometry, morphology

from .signals import evaluate_signals

RULE_VERSION = "+".join(
    (geometry.RULE_VERSION, morphology.RULE_VERSION, morphology.STROKE_STRUCTURE_VERSION)
)
SHANGHAI = timezone(timedelta(hours=8))


def project(bars, period, indicators):
    daily = period in ("1d", "day")
    by_key, visible_at, inputs = {}, {}, []
    for bar in bars:
        key = (
            bar.ts.astimezone(SHANGHAI).date().isoformat()
            if daily
            else bar.ts.astimezone(UTC).isoformat().replace("+00:00", "Z")
        )
        if key in by_key:
            raise ValueError("同一采样时段包含多条行情。")
        by_key[key] = bar
        visible_at[key] = (
            max(bar.available_at, visible_at[inputs[-1].date]) if inputs else bar.available_at
        )
        inputs.append(geometry.PriceBar(key, bar.high, bar.low))
    if period == "1m":
        from itertools import groupby

        from market_research.minute_structure import _blocks

        blocks = [
            block
            for _, batch in groupby(
                inputs, key=lambda p: by_key[p.date].ts.astimezone(SHANGHAI).date()
            )
            for block in _blocks(
                [{"minuteEndAt": p.date, "high": p.high, "low": p.low} for p in batch]
            )
        ]
    else:
        blocks = [inputs]
    layers = {
        k: []
        for k in (
            "merged_bars",
            "fractals",
            "strokes",
            "segments",
            "centers",
            "moves",
            "relations",
            "stroke_centers",
            "stroke_moves",
            "signals",
            "divergences",
        )
    }
    issues = []
    indexed = {}

    def convert(row, rule):
        parents = list(
            dict.fromkeys(
                [*row["children"], *row.get("closure_evidence", []), *row.get("evidence", [])]
            )
        )
        start = row.get("start")
        end = row.get("end")
        if not start:  # A relation spans its two centers.
            start, end = indexed[parents[0]]["start"], indexed[parents[-1]]["end"]
        seen = row.get("first_seen_at") or row.get("observed_at") or end
        confirmed = row.get("confirmed_at")
        latest = max(
            filter(
                None,
                (
                    seen,
                    end,
                    confirmed,
                    row.get("raw_end"),
                    row.get("updated_at"),
                    row.get("closed_at"),
                    row.get("blocked_at"),
                    row.get("observed_at"),
                ),
            )
        )
        status = row.get("status", "observed")
        parent_evidence = [
            raw
            for key in parents
            for raw in ([by_key[key].id] if key in by_key else indexed[key]["evidence_ids"])
        ]
        evidence = list(dict.fromkeys([*parent_evidence, by_key[seen].id, by_key[latest].id]))
        obj = {
            **row,
            "start": start,
            "end": end,
            "structural_level": row["level"],
            "monitor_status": status,
            "status": "candidate" if status == "forming" else status,
            "start_at": by_key[start].ts,
            "endpoint_at": by_key[end].ts,
            "available_at": visible_at[seen],
            "confirmed_at": visible_at[confirmed] if confirmed else None,
            "revision_available_at": visible_at[latest],
            "parent_ids": parents,
            "evidence_ids": evidence,
            "rule_ids": [rule],
            "quality": "monitor",
        }
        for key in ("low", "high", "price", "start_price", "end_price", "zd", "zg", "dd", "gg"):
            if key in obj:
                obj[key] = Decimal(obj[key])
        if row["kind"] == "merged":
            obj.update(
                end_at=by_key[end].ts,
                raw_ids=parent_evidence,
                parent_ids=parent_evidence,
                high_at=by_key[row["high_at"]].ts,
                low_at=by_key[row["low_at"]].ts,
            )
        elif row["kind"] == "fractal":
            obj.update(kind=row["direction"], center_id=parents[1])
        indexed[row["id"]] = obj
        return obj

    for block in blocks:
        result = (
            geometry.analyze_geometry(block) if daily else geometry.analyze_minute_geometry(block)
        )
        issues.extend(result["issues"])
        for layer in ("merged", "fractals", "strokes", "segments"):
            target = "merged_bars" if layer == "merged" else layer
            layers[target].extend(convert(row, geometry.RULE_VERSION) for row in result[layer])
        active = result["active_chain_start"]
        for source, prefix, analyze in (
            ("segments", "", morphology.analyze_morphology),
            ("strokes", "stroke_", morphology.analyze_stroke_structure),
        ):
            levels = analyze(result[source], active_chain_start=active)
            for row in levels["centers"]:
                center = convert(row, levels["rule_version"])
                closure = row["closure_evidence"]
                if closure:
                    depart = indexed[closure[0]]
                    clears = (
                        depart["end_price"] > center["zg"]
                        if depart["direction"] == "up"
                        else depart["end_price"] < center["zd"]
                    )
                    if not clears:
                        closure = []
                center.update(
                    member_ids=row["children"],
                    seed_ids=row["children"][:3],
                    departure_id=closure[0] if closure else None,
                    retest_id=closure[1] if closure else None,
                    phase=row["lifecycle"],
                )
                layers[prefix + "centers"].append(center)
            if not prefix:
                layers["relations"].extend(
                    convert(row, levels["rule_version"]) for row in levels["relations"]
                )
            for row in levels["moves"]:
                move = convert(row, levels["rule_version"])
                centers = [indexed[k] for k in row["children"]]
                ids = {k for c in centers for k in [*c["member_ids"], *c["closure_evidence"]]}
                # Include connectors between centers, in the same contiguous chain.
                components = [c for c in result[source] if c["chain_start"] == row["chain_start"]]
                indices = [i for i, c in enumerate(components) if c["id"] in ids]
                move.update(
                    type=row["classification"],
                    center_ids=row["children"],
                    completion_ids=[],
                    member_ids=[c["id"] for c in components[min(indices) : max(indices) + 1]],
                    display_price=centers[-1]["zg"],
                )
                layers[prefix + "moves"].append(move)
    # A06 consumes confirmed segment evidence. L0 stroke observations stay in their own layer.
    qualified = {
        **layers,
        "moves": [
            m
            for m in layers["moves"]
            if m["type"] in ("range", "up", "down") and m["monitor_status"] == "forming"
        ],
    }
    layers.update(evaluate_signals(layers["segments"], qualified, indicators))
    merged_ids = {key for row in layers["merged_bars"] for key in row["raw_ids"]}
    return {
        **layers,
        "issues": issues,
        "pending_ids": [b.id for b in bars if b.id not in merged_ids],
    }
