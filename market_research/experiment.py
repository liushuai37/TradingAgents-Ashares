"""Run the five ICBC daily baselines and a prefix-by-prefix replay on a pinned snapshot."""

import argparse
import cProfile
import hashlib
import json
import os
import platform
import pstats
import sqlite3
import statistics
import tempfile
import time
import tracemalloc
from collections import Counter
from datetime import date
from pathlib import Path

from . import geometry, morphology
from .data import load_snapshot
from .storage import publish_new

STARTS = {
    "A": "2006-10-27",
    "B": "2010-01-01",
    "C": "2015-01-01",
    "D": "2020-01-01",
    "E": "2025-01-01",
}
LAYERS = ("merged", "fractals", "strokes", "features", "segments", "centers", "moves", "relations")
COMPARE = ("fractals", "strokes", "segments", "centers", "moves")


def encode(value):
    return json.dumps(
        value, ensure_ascii=False, allow_nan=False, separators=(",", ":"), default=str
    )


def calculate(bars):
    layers = geometry.analyze_geometry(bars)
    levels = morphology.analyze_morphology(
        layers["segments"], active_chain_start=layers.get("active_chain_start")
    )
    return {**layers, **levels}


def summarize(result):
    counts = {layer: len(result[layer]) for layer in LAYERS}
    lag = {}
    for layer in COMPARE:
        delays = [
            (date.fromisoformat(r["confirmed_at"]) - date.fromisoformat(r["end"])).days
            for r in result[layer]
            if r.get("confirmed_at") and r["kind"] != "center"
        ]
        if delays:
            lag[layer] = {
                "n": len(delays),
                "median_days": statistics.median(delays),
                "min_days": min(delays),
                "max_days": max(delays),
            }
    by_level = {}
    for level in range(1, result["max_level"] + 1):
        moves = [m for m in result["moves"] if m["level"] == level]
        durations = [
            (date.fromisoformat(m["end"]) - date.fromisoformat(m["start"])).days
            for m in moves
            if m["status"] == "confirmed"
        ]
        by_level[level] = {
            "centers": sum(c["level"] == level for c in result["centers"]),
            "moves_by_class_and_status": dict(
                Counter(f"{m['classification']}/{m['status']}" for m in moves)
            ),
            "completed_move_duration_calendar_days": {
                "n": len(durations),
                "min": min(durations, default=None),
                "median": statistics.median(durations) if durations else None,
                "max": max(durations, default=None),
            },
        }
    return {
        "counts": counts,
        "max_level": result["max_level"],
        "active_max_level": result["active_max_level"],
        "chains": result["chains"],
        "levels": by_level,
        "endpoint_confirmation_lag": lag,
        "by_status": {
            layer: dict(Counter(r.get("status", "observed") for r in result[layer]))
            for layer in LAYERS
        },
        "last_confirmed_endpoint": {
            layer: max(
                (r["end"] for r in result[layer] if r.get("status") == "confirmed"), default=None
            )
            for layer in COMPARE
        },
        "stop_reason": result["stop_reason"],
        "issues": result["issues"],
        "fractals_by_direction": dict(Counter(f["direction"] for f in result["fractals"])),
        "open_structures": {
            layer: [
                r["id"]
                for r in result[layer]
                if r.get("status") == "forming" or r.get("lifecycle") == "open"
            ]
            for layer in LAYERS
        },
    }


def _signature(record):
    # Runtime IDs and ordinal indices may change with T0. Match dated price structures.
    fields = (
        "level",
        "start",
        "end",
        "raw_start",
        "raw_end",
        "direction",
        "classification",
        "status",
        "lifecycle",
        "high",
        "low",
        "price",
        "start_price",
        "end_price",
        "zd",
        "zg",
        "dd",
        "gg",
        "confirmed_at",
        "closed_at",
        "blocked_at",
    )
    return (
        *(record.get(key) for key in fields),
        *(
            tuple(record.get(key, ()))
            for key in ("children", "evidence", "closure_evidence", "z_children")
        ),
    )


def compare(a, b, start):
    result = {}
    for layer in COMPARE:
        left, right = (
            {_signature(r) for r in run[layer] if r["raw_start"] >= start} for run in (a, b)
        )
        both, union = left & right, left | right
        # A matching tail means all *observed* objects after the last mismatch agree.
        mismatch_end = max((s[2] for s in left ^ right), default=None)
        tail = [s for s in both if mismatch_end is None or s[1] > mismatch_end]
        result[layer] = {
            "left": len(left),
            "right": len(right),
            "matched": len(both),
            "jaccard": len(both) / len(union) if union else None,
            "last_mismatch_end": mismatch_end,
            "matching_tail_count": len(tail),
            "matching_tail_start": min((s[1] for s in tail), default=None),
        }
    return result


def _indexed(result):
    return {layer: {r["id"]: r for r in result[layer]} for layer in LAYERS}


def record_replay(db, bars, replay_start):
    """Freeze the first requested prefix and record observed changes on each subsequent bar."""
    previous = {layer: {} for layer in LAYERS}
    for end, bar in enumerate(bars, 1):
        if bar.date < replay_start:
            continue
        result = calculate(bars[:end])
        current = _indexed(result)
        updates = {}
        for layer in LAYERS:
            old, new = previous[layer], current[layer]
            changed = [r for key, r in new.items() if r != old.get(key)]
            removed = sorted(old.keys() - new.keys())
            common_confirmed = [key for key in old if old[key].get("status") == "confirmed"]
            updates[layer] = {
                "put": changed,
                "remove": removed,
                "stable_confirmed": sum(old[key] == new.get(key) for key in common_confirmed),
                "changed_confirmed": [key for key in common_confirmed if old[key] != new.get(key)],
            }
        meta = {k: v for k, v in result.items() if k not in LAYERS}
        db.execute("INSERT INTO replay VALUES (?, ?, ?)", (bar.date, encode(updates), encode(meta)))
        previous = current


def _profile(bars):
    started = time.perf_counter()
    result = calculate(bars)
    wall_seconds = time.perf_counter() - started
    profiler = cProfile.Profile()
    tracemalloc.start()
    try:
        started = time.perf_counter()
        profiler.runcall(calculate, bars)
        elapsed = time.perf_counter() - started
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    stats = pstats.Stats(profiler).stats
    hotspots = sorted(
        ((key, stat[2]) for key, stat in stats.items() if "market_research" in key[0]),
        key=lambda row: row[1],
        reverse=True,
    )
    return result, {
        "wall_seconds": wall_seconds,
        "instrumented_seconds": elapsed,
        "python_peak_bytes": peak,
        "hotspots_self_seconds": [
            {"function": f"{Path(k[0]).name}.{k[2]}", "seconds": t} for k, t in hotspots[:5]
        ],
    }


def run(snapshot_path, output, replay_from=None):
    snapshot = load_snapshot(snapshot_path)
    if snapshot.metadata["symbol"] != "601398.SH":
        raise ValueError("the ICBC sensitivity experiment requires 601398.SH")
    raw = snapshot.bars
    if not raw:
        raise ValueError("snapshot contains no bars")
    bars = [geometry.PriceBar(b.date, b.high, b.low) for b in raw]
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists():
        raise FileExistsError(output)
    descriptor, tmp = tempfile.mkstemp(prefix=".experiment-", dir=output.parent)
    os.close(descriptor)
    try:
        db = sqlite3.connect(tmp)
        try:
            db.executescript("""
                CREATE TABLE manifest (json TEXT NOT NULL);
                CREATE TABLE bars (day TEXT PRIMARY KEY, json TEXT NOT NULL);
                CREATE TABLE variants (name TEXT PRIMARY KEY, json TEXT NOT NULL);
                CREATE TABLE replay (day TEXT PRIMARY KEY, delta TEXT NOT NULL, meta TEXT NOT NULL);
            """)
            bar_fields = (
                "date",
                "open",
                "high",
                "low",
                "close",
                "raw_open",
                "raw_high",
                "raw_low",
                "raw_close",
                "factor",
                "volume",
            )
            db.executemany(
                "INSERT INTO bars VALUES (?,?)",
                ((b.date, encode({k: getattr(b, k) for k in bar_fields})) for b in raw),
            )
            report = {
                "format": 1,
                "symbol": "601398.SH",
                "sampling": "1d",
                "python_version": platform.python_version(),
                "source_sha256": {
                    filename: hashlib.sha256(
                        Path(__file__).with_name(filename).read_bytes()
                    ).hexdigest()
                    for filename in ("data.py", "price_intervals.py", "geometry.py", "morphology.py", "experiment.py")
                },
                "data": snapshot.metadata,
                "geometry_version": geometry.RULE_VERSION,
                "morphology_version": morphology.RULE_VERSION,
                "t1_bar": bars[-1].date,
                "experiments": {},
                "comparisons": {},
            }
            runs = {}
            for name, start in STARTS.items():
                sample = [bar for bar in bars if bar.date >= start]
                if not sample:
                    report["experiments"][name] = {"requested_start": start, "raw_count": 0}
                    continue
                result, perf = _profile(sample)
                report["experiments"][name] = {
                    "requested_start": start,
                    "actual_start": sample[0].date,
                    "raw_count": len(sample),
                    **summarize(result),
                    "performance": perf,
                }
                for other, baseline in runs.items():
                    report["comparisons"][f"{other}-{name}"] = {
                        "common_start": sample[0].date,
                        **compare(baseline, result, sample[0].date),
                    }
                db.execute("INSERT INTO variants VALUES (?,?)", (name, encode(result)))
                runs[name] = result
            started = time.perf_counter()
            start_date = replay_from or STARTS["A"]
            if (
                date.fromisoformat(start_date).isoformat() != start_date
                or start_date > bars[-1].date
            ):
                raise ValueError("invalid replay start")
            record_replay(db, [b for b in bars if b.date >= STARTS["A"]], start_date)
            first, last, count = db.execute(
                "SELECT min(day), max(day), count(*) FROM replay"
            ).fetchone()
            report["replay"] = {
                "first_observation": first,
                "last_observation": last,
                "prefix_count": count,
                "seconds": time.perf_counter() - started,
            }
            db.execute("INSERT INTO manifest VALUES (?)", (encode(report),))
            db.commit()
        finally:
            db.close()
        publish_new(tmp, output)
        return report
    finally:
        Path(tmp).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("snapshot", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument(
        "--replay-from", help="first observation to persist (calculation T0 stays fixed)"
    )
    args = parser.parse_args()
    report = run(args.snapshot, args.output, args.replay_from)
    print(encode(report))


if __name__ == "__main__":
    main()
