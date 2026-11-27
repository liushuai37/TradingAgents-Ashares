"""Keep the exact calculated series a user sends from the comparison view to research."""
from hashlib import sha256
import json

from fastapi import HTTPException
from sqlalchemy import JSON, Column, String, Table, select
from sqlalchemy.dialects import postgresql, sqlite

from .store import schema

snapshots = Table(
    "comparison_snapshots", schema,
    Column("id", String(64), primary_key=True),
    Column("payload", JSON, nullable=False),
)


def save_comparison(store, comparison):
    content = json.dumps(comparison, sort_keys=True, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
    ref = sha256(content.encode("utf-8")).hexdigest()
    insert = postgresql.insert if store.db.dialect.name == "postgresql" else sqlite.insert
    with store.db.begin() as conn:
        conn.execute(insert(snapshots).values(id=ref, payload=comparison)
                     .on_conflict_do_nothing(index_elements=[snapshots.c.id]))
    return {"snapshotId": ref, "comparison": comparison}


def load_comparison(store, ref):
    with store.db.connect() as conn:
        row = conn.scalar(select(snapshots.c.payload).where(snapshots.c.id == ref))
    if row is None:
        raise HTTPException(404, "找不到这份对比快照，请重新查询。")
    return row


def validate_research_comparison(store, ref, data):
    query = load_comparison(store, ref)["query"]
    if (query["mode"], query["symbol"], query["asOf"]) != (data["mode"], data["symbol"], data["date"]):
        raise HTTPException(422, "研究的行情来源、股票和截止日期必须与所选对比快照一致。")
