"""Versioned research text, its operator-editable catalog and immutable per-run selections."""
from datetime import datetime, timezone
from functools import lru_cache
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from typing import Annotated

from fastapi import APIRouter, Header, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Column, ForeignKey, ForeignKeyConstraint, Index, Integer, String, Table, Text, func, insert, select

from .store import schema, session_runs, tasks

ROOT = Path(__file__).resolve().parents[1]
MAX_BYTES = 32768
Digest = Annotated[str, Field(pattern="^[0-9a-f]{64}$")]
router = APIRouter(prefix="/api/research")

texts = Table("research_material_texts", schema,
    Column("material", String(128), primary_key=True), Column("version", String(64), primary_key=True),
    Column("kind", String(16), nullable=False), Column("owner", String(80), nullable=False),
    Column("label", String(120), nullable=False), Column("content", Text, nullable=False))
editions = Table("research_material_editions", schema,
    Column("seq", Integer, primary_key=True), Column("material", String(128), nullable=False),
    Column("version", String(64), nullable=False), Column("updated", String(32), nullable=False),
    Column("actor", String(128), nullable=False),
    ForeignKeyConstraint(["material","version"], [texts.c.material, texts.c.version]))
Index("research_material_history", editions.c.material, editions.c.seq)
captures = Table("research_run_material_capture", schema,
    Column("task", String(36), ForeignKey("research_session_runs.task"), primary_key=True))
bindings = Table("research_run_material_bindings", schema,
    Column("task", String(36), ForeignKey(captures.c.task), primary_key=True),
    Column("material", String(128), primary_key=True), Column("version", String(64), nullable=False),
    Column("ordinal", Integer, nullable=False), Column("updated", String(32), nullable=False),
    ForeignKeyConstraint(["material","version"], [texts.c.material, texts.c.version]))
Index("research_runs_by_material_version", bindings.c.material, bindings.c.version)


class Edit(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expectedVersion: Digest
    content: str = Field(min_length=1, max_length=MAX_BYTES)


@lru_cache(maxsize=1)
def catalog():
    rows = json.loads((ROOT / "src/extensions/research-materials.json").read_text(encoding="utf-8"))["materials"]
    result = {}
    for item in rows:
        key = item["id"]
        if (not re.fullmatch(r"[a-z][a-z0-9_.-]{0,127}", key) or key in result
                or item["kind"] not in {"skill","tool","reference"}):
            raise ValueError("研究资料注册表无效。")
        result[key] = item
    return result


def _registered(material_id):
    item = catalog().get(material_id)
    if item is None:
        raise HTTPException(404, "未注册此项研究资料。")
    return item


def _bytes(content):
    if not isinstance(content, str) or not content.strip() or "\0" in content:
        raise HTTPException(422, "资料需要有内容，且不能包含空字符。")
    try:
        raw = content.encode("utf-8")
    except UnicodeEncodeError:
        raise HTTPException(422, "资料必须是有效的 UTF-8 文字。") from None
    if len(raw) > MAX_BYTES:
        raise HTTPException(422, f"每份资料的 UTF-8 正文上限为 {MAX_BYTES} 字节。")
    return raw


def _initial(item):
    if item["kind"] == "tool":
        return item["seedText"]
    base = ROOT / "src/extensions/methods" / item["owner"]
    src = (ROOT / item["sourcePath"]).resolve(strict=True)
    expected = base / ("SKILL.md" if item["kind"] == "skill" else "references")
    if src.suffix.lower() != ".md" or (src != expected if item["kind"] == "skill" else not src.is_relative_to(expected)):
        raise RuntimeError("研究资料种子文件不在已注册的方法目录内。")
    value = src.read_text(encoding="utf-8")
    if item["kind"] == "skill":
        parts = re.split(r"(?m)^---[ \t]*\n", value, maxsplit=2)
        if len(parts) != 3 or parts[0]:
            raise RuntimeError("已注册的方法文件缺少有效的元信息边界。")
        value = parts[2]
    return value


def _directory(conn):
    if folder := os.environ.get("RESEARCH_MATERIALS_DIR"):
        return Path(folder).absolute()
    url = conn.engine.url
    directory = ROOT / ".research"
    if url.get_backend_name() == "sqlite" and url.database and url.database != ":memory:":
        directory = Path(url.database).resolve().parent
    return directory / "research-home"


def _link(info):
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def _write_file(conn, material_id, version, raw):
    # Only catalog IDs and content hashes can form names. An edition's database row publishes the file.
    folder = _directory(conn) / material_id
    temp = None
    try:
        for part in reversed((folder, *folder.parents)):
            if part == part.parent:
                continue
            try:
                info = part.lstat()
            except FileNotFoundError:
                part.mkdir(exist_ok=True)
                info = part.lstat()
            if _link(info) or not stat.S_ISDIR(info.st_mode):
                raise HTTPException(409, "研究资料目录不能通过链接或重解析点访问。")
        target = folder / (version + ".md")
        try:
            info = target.lstat()
        except FileNotFoundError:
            info = None
        if info:
            if _link(info) or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise HTTPException(409, "资料版本必须为独立的普通文件。")
            if info.st_size != len(raw) or target.read_bytes() != raw:
                raise HTTPException(409, "磁盘上的资料内容与已发布摘要不符。")
            return
        with tempfile.NamedTemporaryFile(prefix=".pending-", dir=folder, delete=False) as target_file:
            temp = Path(target_file.name)
            target_file.write(raw)
            target_file.flush()
            os.fsync(target_file.fileno())
        os.replace(temp, target)
    except OSError as exc:
        raise HTTPException(503, "研究资料的服务器目录暂不可用。") from exc
    finally:
        if temp is not None:
            temp.unlink(missing_ok=True)


def _publish(conn, item, content, actor):
    raw = _bytes(content)
    version = hashlib.sha256(raw).hexdigest()
    material_id = item["id"]
    _write_file(conn, material_id, version, raw)
    existing = conn.scalar(select(texts.c.content).where(texts.c.material == material_id, texts.c.version == version))
    if existing is None:
        conn.execute(insert(texts).values(material=material_id, version=version, content=content,
                     kind=item["kind"], owner=item["owner"], label=item["label"]))
    elif existing != content:
        raise HTTPException(409, "研究资料归档的正文与版本摘要不符。")
    now = datetime.now(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    conn.execute(insert(editions).values(material=material_id, version=version, updated=now, actor=actor))
    return {**{key:item[key] for key in ("id","kind","owner","label")}, "version":version,"content":content,"updatedAt":now}


def _detail(row):
    if row.content is None or hashlib.sha256(row.content.encode("utf-8")).hexdigest() != row.version:
        raise HTTPException(409, "研究资料的归档摘要校验失败。")
    return {"id":row.material, "kind":row.kind, "owner":row.owner, "label":row.label,
            "version":row.version, "updatedAt":row.updated, "content":row.content}


def _check_new_materials(conn, material_ids):
    if material_ids and conn.scalar(select(texts.c.material).where(texts.c.material.in_(material_ids)).limit(1)):
        raise HTTPException(409, "研究资料有已保存的原文，但缺少对应的发布记录。")


def _read(conn, item, version=None):
    query = select(texts, editions.c.updated).outerjoin_from(editions, texts).where(editions.c.material == item["id"])
    if version:
        query = query.where(editions.c.version == version)
    row = conn.execute(query.order_by(editions.c.seq.desc()).limit(1)).first()
    if row is None:
        if version:
            raise HTTPException(404, "未找到此资料的指定版本。")
        _check_new_materials(conn, [item["id"]])
        return _publish(conn, item, _initial(item), "release")
    view = _detail(row)
    _write_file(conn, row.material, row.version, row.content.encode("utf-8"))
    return view


def validate_edit(conn, material_id, expected_version, content):
    item = _registered(material_id)
    if not isinstance(expected_version, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_version):
        raise HTTPException(422, "需要提供当前资料的版本摘要。")
    _bytes(content)
    current = _read(conn, item)
    if current["version"] != expected_version:
        raise HTTPException(409, "资料已有新版本，请重新读取后合并修改。")
    return current


def edit_material(conn, material_id, expected_version, content, *, actor="operator"):
    current = validate_edit(conn, material_id, expected_version, content)
    if current["content"] == content:
        return current
    return _publish(conn, _registered(material_id), content, actor)


def _selection(conn, data):
    from .framework_instances import instances
    automatic = bool(data.get("automaticEventId"))
    instance_ids = set(data.get("frameworkInstanceIds") or [])
    has_frameworks = bool(instance_ids)
    if automatic:
        from .automatic_research import signals
        ctx = conn.scalar(select(signals.c.context).where(signals.c.id == data["automaticEventId"]))
        if ctx:
            instance_ids.update(f["instanceId"] for f in ctx["frameworks"])
            instance_ids.add(ctx["signal"]["instanceId"])
    frameworks = set(conn.scalars(select(instances.c.definition["frameworkId"].as_string())
                     .where(instances.c.id.in_(instance_ids), instances.c.symbol == data.get("symbol")))) if instance_ids else set()
    workflow = data.get("workflowId") or "general"
    flags = {"automatic": automatic, "frameworks": has_frameworks, "cockpit": bool(data.get("cockpitSnapshotId"))}
    for item in catalog().values():
        if data.get("mode") not in item.get("modes", ["offline","tushare"]):
            continue
        if ((not automatic and workflow in item["workflows"]) or flags.get(item.get("usage"), False)
                or frameworks.intersection(item.get("frameworks", []))):
            yield item


def attach_materials(conn, task_id, data, config, retry_of=None):
    if retry_of:
        if conn.scalar(select(captures.c.task).where(captures.c.task == retry_of)) is None:
            return
        conn.execute(insert(captures).values(task=task_id))
        for row in conn.execute(select(bindings).where(bindings.c.task == retry_of)).mappings():
            conn.execute(insert(bindings).values(**{**row, "task":task_id}))
        return
    conn.execute(insert(captures).values(task=task_id))
    for ordinal, item in enumerate(_selection(conn, data)):
        current = _read(conn, item)
        conn.execute(insert(bindings).values(task=task_id, ordinal=ordinal, material=item["id"],
                     version=current["version"], updated=current["updatedAt"]))


def read_run_materials(store, sid, rid):
    with store.db.connect() as conn:
        store._session_run(conn, sid, rid)
        captured = conn.scalar(select(captures.c.task).where(captures.c.task == rid))
        rows = conn.execute(select(texts, bindings.c.updated).outerjoin_from(bindings, texts)
                            .where(bindings.c.task == rid).order_by(bindings.c.ordinal))
        return {"sessionId":sid, "runId":rid, "coverage":"captured" if captured else "unrecorded",
                "materials":[_detail(row) for row in rows]}


def _catalog_metadata(conn, registered):
    current = (select(func.max(editions.c.seq)).where(editions.c.material.in_(registered))
               .group_by(editions.c.material))
    query = (select(editions.c.material.label("id"), editions.c.version, editions.c.updated.label("updatedAt"),
                    texts.c.label, texts.c.kind, texts.c.owner)
             .outerjoin_from(editions, texts).where(editions.c.seq.in_(current)))
    result = {}
    for row in conn.execute(query).mappings():
        if row["kind"] is None:
            raise HTTPException(409, "研究资料的当前版次引用了缺失的原文。")
        result[row["id"]] = dict(row)
    return result


@router.get("/materials")
def list_materials(request: Request):
    store = request.app.state.store
    registered = catalog()
    with store.db.connect() as conn:
        current = _catalog_metadata(conn, registered)
    if len(current) < len(registered):
        with store._write() as conn:
            # Another process can publish the missing seeds before we obtain the writer lock.
            current = _catalog_metadata(conn, registered)
            missing = registered.keys() - current.keys()
            _check_new_materials(conn, missing)
            for material_id in missing:
                item = registered[material_id]
                published = _publish(conn, item, _initial(item), "release")
                current[material_id] = {k:v for k,v in published.items() if k != "content"}
    return {"materials":[current[material_id] for material_id in registered]}


@router.get("/materials/{material_id}")
def get_material(material_id: str, request: Request, version: str | None = Query(None, pattern="^[0-9a-f]{64}$")):
    with request.app.state.store._write() as conn:
        return _read(conn, _registered(material_id), version)


@router.put("/materials/{material_id}")
def put_material(material_id: str, body: Edit, request: Request,
                 action: str = Header(alias="X-Research-Decision")):
    if action != "user" or request.headers.get("sec-fetch-site") == "cross-site":
        raise HTTPException(403, "请在研究资料页面确认此次编辑。")
    with request.app.state.store._write() as conn:
        return edit_material(conn, material_id, body.expectedVersion, body.content)


@router.get("/materials/{material_id}/versions")
def list_versions(material_id: str, request: Request, offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100)):
    with request.app.state.store._write() as conn:
        _read(conn, _registered(material_id))
        rows = conn.execute(select(editions.c.version, editions.c.updated.label("updatedAt"), editions.c.actor)
                            .where(editions.c.material == material_id).order_by(editions.c.seq.desc())
                            .offset(offset).limit(limit + 1)).mappings().all()
    return {"versions": [dict(row) for row in rows[:limit]], "nextOffset": offset + limit if len(rows) > limit else None}


@router.get("/sessions/{sid}/runs/{rid}/materials")
def run_materials(sid: str, rid: str, request: Request):
    return read_run_materials(request.app.state.store, sid, rid)


@router.get("/materials/{material_id}/runs")
def runs_for_version(material_id: str, version: Digest, request: Request,
                     offset: int = Query(0, ge=0), limit: int = Query(20, ge=1, le=100),
                     until: datetime | None = None):
    _registered(material_id)
    now = datetime.now(timezone.utc)
    if until and (until.tzinfo is None or until > now):
        raise HTTPException(422, "列表时间上界须使用已发生的带时区时间。")
    boundary = (until or now).astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00","Z")
    query = (select(tasks.c.id.label("runId"), session_runs.c.session_id.label("sessionId"), tasks.c.status,
                    tasks.c.created_at.label("createdAt"), tasks.c.input["mode"].as_string().label("mode"),
                    tasks.c.input["symbol"].as_string().label("symbol"), tasks.c.input["date"].as_string().label("date"))
             .select_from(bindings.join(tasks, bindings.c.task == tasks.c.id)
                          .join(session_runs, session_runs.c.task == tasks.c.id))
             .where(bindings.c.material == material_id, bindings.c.version == version,
                    tasks.c.created_at <= boundary)
             .order_by(tasks.c.created_at.desc(), tasks.c.id.desc()).offset(offset).limit(limit+1))
    with request.app.state.store.db.connect() as conn:
        if conn.scalar(select(texts.c.material).where(texts.c.material == material_id, texts.c.version == version)) is None:
            raise HTTPException(404, "未找到此资料的指定版本。")
        rows = conn.execute(query).mappings().all()
    return {"id":material_id, "version":version, "until":boundary, "runs":[dict(row) for row in rows[:limit]],
            "nextOffset":offset+limit if len(rows)>limit else None}
