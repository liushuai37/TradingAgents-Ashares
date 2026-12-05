"""Discovery and identity of published format-1 archives shared by all read interfaces."""

import hashlib
import json
import logging
import os
import re
import sqlite3
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path

from ..instruments import SYMBOL

ROOT = Path(__file__).resolve().parents[2]
SHA256 = r"^[0-9a-f]{64}$"
log = logging.getLogger(__name__)


def writable_archive_root():
    configured = os.getenv("RESEARCH_MARKET_EXPERIMENT_DIR")
    return Path(configured).resolve() if configured else ROOT / ".research" / "market-research"


def _files(patterns):
    roots = [writable_archive_root()]
    if not os.getenv("RESEARCH_MARKET_EXPERIMENT_DIR"):
        roots.append(ROOT / "reports" / "icbc-20261202")
    for root in roots:
        root = root.resolve()
        for pattern in patterns:
            for path in sorted(root.glob(pattern)):
                resolved = path.resolve()
                if resolved.is_relative_to(root) and resolved.is_file():
                    yield resolved


def database_files():
    yield from _files(("*.sqlite", "*/*.sqlite"))


def snapshot_files():
    yield from _files(("snapshot.json", "*/snapshot.json"))


def connect(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA trusted_schema=OFF")
    return db


def _entry(report, raw_manifest):
    data = report["data"]
    symbol = report["symbol"]
    snapshot = data["data_version"]
    if (report["format"] != 1 or not re.fullmatch(SYMBOL, symbol)
            or data["symbol"] != symbol or not re.fullmatch(SHA256, snapshot)):
        raise ValueError("invalid market experiment manifest")
    run_id = hashlib.sha256(raw_manifest.encode()).hexdigest()
    return {
        "runId": run_id, "symbol": symbol, "snapshotId": snapshot, "model": "chanlun",
        "ruleVersion": report["geometry_version"], "morphologyVersion": report["morphology_version"],
        "asOf": data["t1"], "lastBar": report["t1_bar"], "from": data["actual_start"],
        "viewerUrl": f"/api/market-monitor/stocks/{symbol}/experiments/{run_id}/viewer/",
    }


def describe(raw_manifest):
    return _entry(json.loads(raw_manifest), raw_manifest)


@dataclass(frozen=True)
class Archive:
    path: Path
    entry: dict
    manifest: dict


def archived_runs(symbol=None):
    for path in database_files():
        try:
            with closing(connect(path)) as db:
                row = db.execute("SELECT json FROM manifest LIMIT 1").fetchone()
            if row:
                manifest = json.loads(row[0])
                entry = _entry(manifest, row[0])
                if symbol is None or symbol == entry["symbol"]:
                    yield Archive(path, entry, manifest)
        except (sqlite3.Error, ValueError, KeyError, TypeError, OSError) as exc:
            log.warning("无法读取实验清单 %s (%s)", path.name, type(exc).__name__)


def published(symbol=None):
    for archive in archived_runs(symbol):
        yield archive.path, archive.entry
