"""Read published format-1 market research experiments independently of Agent tasks."""
import json
from contextlib import closing
from datetime import date
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, HTTPException, Path as PathParam, Query
from fastapi.responses import FileResponse

from market_research.frameworks.archives import SHA256, SYMBOL, connect, published
from market_research.viewer import observation

ROOT = Path(__file__).resolve().parents[1]
PREFIX = "/api/market-monitor"
STOCK = "/stocks/{symbol}/experiments"
VIEW = STOCK + "/{run_id}/viewer/"
router = APIRouter(prefix=PREFIX)
Symbol = Annotated[str, PathParam(pattern=SYMBOL)]
RunId = Annotated[str, PathParam(pattern=SHA256)]
SnapshotFilter = Annotated[str | None, Query(pattern=SHA256)]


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
