"""Read published format-1 market research experiments independently of Agent tasks."""
import hashlib
import json
import logging
import os
import re
import sqlite3
from contextlib import closing
from datetime import date
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Path as PathParam, Query
from fastapi.responses import FileResponse

from market_research.viewer import observation

ROOT = Path(__file__).resolve().parents[1]
PREFIX = "/api/market-monitor"
STOCK = "/stocks/{symbol}/experiments"
VIEW = STOCK + "/{run_id}/viewer/"
router = APIRouter(prefix=PREFIX)
SYMBOL = r"^(?:[0-9]{6}\.(?:SH|SZ|BJ)|T[0-9]{6}\.SH)$"
SHA256 = r"^[0-9a-f]{64}$"
Symbol = Annotated[str, PathParam(pattern=SYMBOL)]
RunId = Annotated[str, PathParam(pattern=SHA256)]
SnapshotFilter = Annotated[str | None, Query(pattern=SHA256)]
logger = logging.getLogger(__name__)


def database_files():
    configured = os.getenv("RESEARCH_MARKET_EXPERIMENT_DIR")
    roots = [Path(configured)] if configured else [
        ROOT / ".research" / "market-research", ROOT / "reports" / "icbc-20261202"
    ]
    for root in roots:
        root = root.resolve()
        for pattern in ("*.sqlite", "*/*.sqlite"):
            for path in sorted(root.glob(pattern)):
                resolved = path.resolve()
                if resolved.is_relative_to(root) and resolved.is_file():
                    yield resolved


def connect(path):
    db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA trusted_schema=OFF")
    return db


def describe(raw_manifest):
    report = json.loads(raw_manifest)
    data = report["data"]
    symbol = report["symbol"]
    snapshot = data["data_version"]
    if (report["format"] != 1 or not re.fullmatch(SYMBOL, symbol)
            or data["symbol"] != symbol or not re.fullmatch(SHA256, snapshot)):
        raise ValueError("invalid market experiment manifest")
    run_id = hashlib.sha256(raw_manifest.encode()).hexdigest()
    url = PREFIX + VIEW.format(symbol=symbol, run_id=run_id)
    return {
        "runId": run_id, "symbol": symbol, "snapshotId": snapshot, "model": "chanlun",
        "ruleVersion": report["geometry_version"], "morphologyVersion": report["morphology_version"],
        "asOf": data["t1"], "lastBar": report["t1_bar"], "from": data["actual_start"],
        "viewerUrl": url,
    }


def published(symbol=None):
    for path in database_files():
        try:
            with closing(connect(path)) as db:
                row = db.execute("SELECT json FROM manifest LIMIT 1").fetchone()
            if row:
                entry = describe(row[0])
                if symbol is None or symbol == entry["symbol"]:
                    yield path, entry
        except (sqlite3.Error, ValueError, KeyError, TypeError, OSError) as exc:
            logger.warning("无法读取实验清单 %s (%s)", path.name, type(exc).__name__)


def listing(symbol, snapshot_id, rule_version, as_of):
    matching = {}
    for _, entry in published(symbol):
        if snapshot_id and entry["snapshotId"] != snapshot_id:
            continue
        if rule_version and entry["ruleVersion"] != rule_version:
            continue
        if as_of and entry["asOf"] != as_of.isoformat():
            continue
        matching[entry["runId"]] = entry
    return {"experiments": sorted(matching.values(), key=lambda e: (e["asOf"], e["runId"]), reverse=True)}


@router.get("/experiments")
def all_experiments(snapshotId: SnapshotFilter = None, ruleVersion: str | None = None, asOf: date | None = None):
    return listing(None, snapshotId, ruleVersion, asOf)


@router.get(STOCK)
def stock_experiments(symbol: Symbol, snapshotId: SnapshotFilter = None, ruleVersion: str | None = None,
                      asOf: date | None = None):
    return listing(symbol, snapshotId, ruleVersion, asOf)


def find_database(symbol, run_id):
    for path, entry in published(symbol):
        if entry["runId"] == run_id:
            return path
    raise HTTPException(404, "未找到该标的的实验记录")


@router.get(VIEW, response_class=FileResponse)
def viewer(symbol: Symbol, run_id: RunId):
    find_database(symbol, run_id)
    return FileResponse(ROOT / "market_research" / "viewer.html", media_type="text/html")


@router.get(VIEW + "api/experiment")
def experiment(symbol: Symbol, run_id: RunId):
    with closing(connect(find_database(symbol, run_id))) as db:
        report = json.loads(db.execute("SELECT json FROM manifest").fetchone()[0])
        report["days"] = [r[0] for r in db.execute("SELECT day FROM replay ORDER BY day")]
        return report


@router.get(VIEW + "api/observation")
def observed(symbol: Symbol, run_id: RunId, variant: Literal["A", "B", "C", "D", "E"] = "A",
             day: date | None = None):
    with closing(connect(find_database(symbol, run_id))) as db:
        try:
            return observation(db, variant, day.isoformat() if day else None)
        except KeyError as exc:
            raise HTTPException(404, str(exc)) from exc
