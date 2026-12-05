"""Schema and source-specific rules for held-stock disclosure polling."""

from collections.abc import Callable
from dataclasses import dataclass

from sqlalchemy import JSON, Column, ForeignKey, Index, Integer, String, Table, UniqueConstraint

from .store import schema


@dataclass(frozen=True)
class LedgerTables:
    work: Table
    polls: Table
    links: Table
    sources: Table
    versions: Table
    records: Table


def ledger_tables(topic, document_length):
    work = Table(
        f"research_{topic}_work",
        schema,
        Column("symbol", String(12), primary_key=True),
        Column("state", JSON, nullable=False),
    )
    polls = Table(
        f"research_{topic}_polls",
        schema,
        Column("seq", Integer, primary_key=True),
        Column("id", String(36), unique=True, nullable=False),
        Column("symbol", String(12), nullable=False),
        Column("recorded", String(32), nullable=False),
        Column("coverage", JSON, nullable=False),
        Column("rows", JSON, nullable=False),
    )
    Index(f"{topic}s_poll_scope", polls.c.symbol, polls.c.recorded)
    links = Table(
        f"research_{topic}_coverage",
        schema,
        Column("seq", Integer, primary_key=True),
        Column("cycle", String(36), nullable=False),
        Column("session", String(36), nullable=False),
        Column("poll", String(36), ForeignKey(polls.c.id), nullable=False),
        Column("recorded", String(32), nullable=False),
        UniqueConstraint("cycle", "poll"),
    )
    Index(f"{topic}s_coverage_cycle", links.c.cycle, links.c.recorded)
    sources = Table(
        f"research_{topic}_raw_rows",
        schema,
        Column("symbol", String(12), primary_key=True),
        Column("digest", String(64), primary_key=True),
        Column("first_seen", String(32), nullable=False),
        Column("raw", JSON, nullable=False),
    )
    versions = Table(
        f"research_{topic}_versions",
        schema,
        Column("symbol", String(12), primary_key=True),
        Column("version", String(64), primary_key=True),
        Column("first_seen", String(32), nullable=False),
    )
    records = Table(
        f"research_position_{topic}s",
        schema,
        Column("seq", Integer, primary_key=True),
        Column("id", String(36), unique=True, nullable=False),
        Column("symbol", String(12), nullable=False),
        Column("strategy", String(80), nullable=False),
        Column("cycle", String(36), nullable=False),
        Column("session", String(36), nullable=False),
        Column("document", String(document_length), nullable=False),
        Column("ann", String(10), nullable=False),
        Column("recorded", String(32), nullable=False),
        Column("poll", String(36), ForeignKey(polls.c.id), nullable=False),
        Column("payload", JSON, nullable=False),
        UniqueConstraint("cycle", "document", "poll"),
    )
    Index(f"{topic}s_event_scope", records.c.symbol, records.c.strategy, records.c.recorded)
    Index(f"{topic}s_event_cycle", records.c.cycle, records.c.document, records.c.seq)
    Index(f"{topic}s_event_session", records.c.session, records.c.recorded)
    return LedgerTables(work, polls, links, sources, versions, records)


@dataclass(frozen=True)
class DisclosureSource:
    topic: str
    dataset: str
    window: int
    reasons: dict
    tables: LedgerTables
    normalize_rows: Callable
    document_key: Callable
    project: Callable
    material_classes: frozenset
    message: Callable
    read: Callable
    receipt_missing: str
    new_evidence_alerts_only: bool = False
