"""Synthetic prices for snapshot/replay invariants only."""

import json
import sqlite3
from contextlib import closing
from datetime import date, timedelta

import pytest

from market_research.data import write_snapshot
from market_research.experiment import LAYERS, calculate, compare, run
from market_research.geometry import PriceBar
from market_research.viewer import observation


def fixture_snapshot(path, symbol="601398.SH"):
    start = date(2024, 12, 10)
    tables = {"daily": [], "adj_factor": [], "trade_cal": []}
    for i in range(60):
        day = start + timedelta(days=i)
        key = {"ts_code": symbol, "trade_date": str(day)}
        is_open = day.weekday() < 5
        tables["trade_cal"].append(
            {"exchange": "SSE", "cal_date": str(day), "is_open": int(is_open)}
        )
        if is_open:
            p = 12 + abs((i % 16) - 8)
            tables["daily"].append(dict(**key, open=p, close=p, low=p - 1, high=p + 1, vol=12))
            tables["adj_factor"].append(dict(**key, adj_factor=2))
    return write_snapshot(path, symbol, start, day, "synthetic-test", tables)


def test_historical_observations_match_independent_full_prefixes(tmp_path):
    src, dest = tmp_path / "input.json", tmp_path / "research.sqlite"
    data = fixture_snapshot(src)
    manifest = run(src, dest)
    assert manifest["data"]["data_version"] == data.metadata["data_version"]
    assert manifest["experiments"]["E"]["actual_start"] == "2025-01-01"
    assert len(manifest["comparisons"]) == 10
    assert manifest["replay"]["prefix_count"] == len(data.bars)
    with closing(sqlite3.connect(dest)) as db:
        for i, bar in enumerate(data.bars, 1):
            observed = observation(db, "A", bar.date)
            assert observed["bars"][-1]["date"] == bar.date
            expected = calculate([PriceBar(b.date, b.high, b.low) for b in data.bars[:i]])
            for layer in LAYERS:
                assert {r["id"]: r for r in observed[layer]} == {
                    r["id"]: r for r in expected[layer]
                }
        with pytest.raises(KeyError):
            observation(db, "E", bar.date)
    with pytest.raises(FileExistsError):
        run(src, dest)


def test_windowed_replay_keeps_full_history(tmp_path):
    src, dest = tmp_path / "input.json", tmp_path / "db"
    data = fixture_snapshot(src)
    day = data.bars[-1].date
    result = run(src, dest, replay_from=day)
    assert result["replay"]["prefix_count"] == 1
    with closing(sqlite3.connect(dest)) as db:
        historical = observation(db, "A", day)
        assert historical["bars"] == observation(db, "A")["bars"]
        assert len(historical["bars"]) == len(data.bars)
        persisted = json.loads(db.execute("SELECT json FROM manifest").fetchone()[0])
        assert persisted["geometry_version"]


def test_wrong_symbol_rejected_and_failed_run_never_published(tmp_path):
    src, dest = tmp_path / "input.json", tmp_path / "db"
    fixture_snapshot(src, "600000.SH")
    with pytest.raises(ValueError, match="601398"):
        run(src, dest)
    assert not dest.exists()


def test_empty_comparison_is_unknown():
    empty = {layer: [] for layer in LAYERS}
    assert compare(empty, empty, "2025-01-01")["segments"]["jaccard"] is None
