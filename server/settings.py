"""Web research preferences. Only effective, non-secret model and data settings enter task snapshots."""
from copy import deepcopy
import json
from pathlib import Path
import subprocess
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import Column, Integer, String, Table, select
from sqlalchemy.dialects import postgresql, sqlite

from .store import schema
from .workflows import resolve_workflow

settings_router = APIRouter()
preferences = Table(
    "console_preferences", schema, Column("id", Integer, primary_key=True),
    Column("defaultModel", String(200)), Column("defaultMode", String(12)),
    Column("defaultDepth", String(12)), Column("maxSteps", Integer),
)
BASE = {"defaultMode": "offline", "defaultDepth": "deep", "defaultModel": None, "maxSteps": None}
ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
DEPTH_STEPS = {"quick": 6, "standard": 15, "deep": None}


class PreferencesPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")
    defaultModel: str | None = Field(None, min_length=1, max_length=200)
    defaultMode: Literal["offline", "tushare"] | None = None
    defaultDepth: Literal["quick", "standard", "deep"] | None = None
    maxSteps: int | None = Field(None, ge=1, le=10000, strict=True)


def read_runtime():
    # Use the same Bun resolver and .env behavior as a worker; do not log its environment.
    from .worker import worker_command
    try:
        result = subprocess.run(worker_command("scripts/research-settings.ts"), cwd=ROOT,
                                capture_output=True, timeout=10, check=True)
        return json.loads(result.stdout)
    except (OSError, ValueError, subprocess.SubprocessError, RuntimeError):
        raise HTTPException(503, "读取服务端模型配置失败。") from None


def read_preferences(store):
    with store.db.connect() as conn:
        row = conn.execute(select(preferences).where(preferences.c.id == 1)).mappings().first()
    return {key: row[key] if row and row[key] is not None else fallback for key, fallback in BASE.items()}


def public_settings(store, runtime=None):
    runtime = runtime if runtime is not None else read_runtime()
    return {
        "defaults": read_preferences(store),
        "profiles": runtime["profiles"], "serverModel": runtime["defaultProfile"],
        "serverMaxSteps": runtime["limits"]["question"]["steps"], "depthCaps": DEPTH_STEPS,
        "tushareConfigured": runtime["tushareConfigured"], "engineVersion": runtime["engineVersion"],
    }


def patch_preferences(store, changes):
    data = changes.model_dump(exclude_unset=True)
    runtime = read_runtime()
    if data.get("defaultModel") is not None and data["defaultModel"] not in runtime["profiles"]:
        raise HTTPException(422, "请选择服务端已配置的模型。")
    if data:
        insert = postgresql.insert if store.db.dialect.name == "postgresql" else sqlite.insert
        stmt = insert(preferences).values(id=1, **data)
        with store.db.begin() as conn:
            conn.execute(stmt.on_conflict_do_update(index_elements=["id"], set_=data))
    return public_settings(store, runtime)


def resolve_task_config(store, task_input, workflow=None):
    if workflow is None:
        workflow = resolve_workflow(task_input)
    if task_input["mode"] == "offline":
        return {"source": "offline", "modelProfile": "offline-fixture", "depth": "offline",
                "timezone": "Asia/Shanghai", "engineVersion": VERSION, "workflow": workflow,
                "limits": {"question": {"steps": max(2, workflow["minSteps"])}}}
    runtime, defaults = read_runtime(), read_preferences(store)
    profile = task_input.get("modelProfile") or defaults["defaultModel"] or runtime["defaultProfile"]
    if not runtime["tushareConfigured"]:
        raise HTTPException(422, "服务端尚未配置 Tushare 凭据。")
    if not profile or profile not in runtime["profiles"]:
        raise HTTPException(422, "所选研究模型未配置或已不可用，请在研究设置中重新选择。")
    depth = task_input.get("depth") or defaults["defaultDepth"]
    limits = deepcopy(runtime["limits"])
    steps = limits["question"]["steps"]
    limits["question"]["steps"] = min(steps, defaults["maxSteps"] or steps, DEPTH_STEPS[depth] or steps)
    if limits["question"]["steps"] < workflow["minSteps"]:
        raise HTTPException(422, f"所选工作流至少需要 {workflow['minSteps']} 个研究步骤，请调整研究上限。")
    config = {"source": "tushare", "modelProfile": profile, "depth": depth, "timezone": "Asia/Shanghai",
              "engineVersion": runtime["engineVersion"], "limits": limits, "workflow": workflow}
    if "sourceBinding" in runtime:
        config["sourceBinding"] = runtime["sourceBinding"]
    if profile.startswith("openai-compatible/"):
        if "modelBinding" in runtime:
            config["modelBinding"] = runtime["modelBinding"]
    elif runtime.get("reasoning"):
        config["reasoning"] = runtime["reasoning"]
    return config


@settings_router.get("/api/settings")
def settings_page(request: Request):
    return public_settings(request.app.state.store)


@settings_router.patch("/api/settings")
def save_settings(request: Request, changes: PreferencesPatch):
    return patch_preferences(request.app.state.store, changes)
