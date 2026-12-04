"""Content-addressed storage for immutable research inputs."""
from hashlib import sha256
import json

from sqlalchemy.dialects import postgresql, sqlite


def retain_snapshot(conn, table, payload):
    content = json.dumps(payload, sort_keys=True, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
    ref = sha256(content.encode("utf-8")).hexdigest()
    insert = postgresql.insert if conn.dialect.name == "postgresql" else sqlite.insert
    conn.execute(insert(table).values(id=ref, payload=payload).on_conflict_do_nothing(index_elements=[table.c.id]))
    return ref
