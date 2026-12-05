"""Resolve versioned research workflows from the same public catalog as the Bun worker."""
import json
from pathlib import Path

from fastapi import APIRouter, HTTPException

router = APIRouter()
CATALOG = Path(__file__).resolve().parents[1] / "src" / "extensions" / "catalog.json"


@router.get("/api/research/workflows")
def workflow_catalog():
    return json.loads(CATALOG.read_text(encoding="utf-8"))


def resolve_workflow(task_input):
    workflow_id = task_input.get("workflowId", "general")
    descriptor = next((item for item in workflow_catalog()["workflows"] if item["id"] == workflow_id), None)
    if descriptor is None:
        raise HTTPException(422, "所选工作流不存在，请重新选择。")
    if descriptor["scope"] == "stock" and task_input.get("symbol") == "A股市场":
        raise HTTPException(422, "所选工作流需要指定一只研究股票。")
    if descriptor["scope"] == "market" and task_input.get("symbol") != "A股市场":
        raise HTTPException(422, "所选工作流需要使用 A 股市场范围。")
    if not descriptor["supportsAttachments"] and any(task_input.get(key) for key in (
            "comparisonId", "marketId", "frameworkInstanceIds", "cockpitSnapshotId")):
        raise HTTPException(422, "所选工作流不能使用此起始快照，请选择通用研究。")
    return descriptor


def validate_retry(task_input, config):
    if not config or not config.get("workflow"):
        return  # Tasks from prior releases used the general workflow.
    saved = config["workflow"]
    available = workflow_catalog()["workflows"]
    if saved["id"] != task_input.get("workflowId", "general") or not any(
        item["id"] == saved["id"] and item["version"] == saved["version"] for item in available
    ):
        raise HTTPException(409, "原任务的工作流版本已不可用，可按当前版本发起新研究。")
