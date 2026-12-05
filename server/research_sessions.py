"""Extract bounded, attributable context from the persisted CLI report format."""

import hashlib
import json

CHECKPOINT_VERSION = 1
EXCERPT_CHARS = 2000


def _part_lines(parts):
    if not isinstance(parts, list):
        return
    for part in parts:
        if not isinstance(part, dict):
            continue
        kind = part.get("kind")
        if kind in ("paragraph", "heading"):
            yield "".join(run["text"] for run in (part.get("runs") or [])
                          if isinstance(run, dict) and isinstance(run.get("text"), str))
        elif kind == "code" and isinstance(part.get("text"), str):
            yield part["text"]
        elif kind == "quote":
            yield from _part_lines(part.get("parts", []))
        elif kind == "list":
            for item in part.get("items") or []:
                yield from _part_lines(item)
        elif kind == "table":
            for row in [part.get("header"), *(part.get("rows") or [])]:
                if isinstance(row, list):
                    yield " | ".join(cell for cell in row if isinstance(cell, str))


def report_excerpt(report, limit=EXCERPT_CHARS):
    if not isinstance(report, dict):
        return ""
    if not report.get("parts") and isinstance(report.get("text"), str):
        return report["text"].strip()[:limit]
    lines = []
    remaining = limit
    for text in _part_lines(report.get("parts") or []):
        text = text.strip()
        if text:
            lines.append(text[:remaining])
            remaining -= len(lines[-1]) + 1
            if remaining <= 0:
                break
    return "\n".join(lines)


def context_entry(task_id, inputs, answer):
    question = inputs.get("question")
    if isinstance(question, str) and question.strip() and isinstance(answer, str) and answer.strip():
        return {"runId": task_id, "date": inputs.get("date"), "question": question[:EXCERPT_CHARS],
                "answer": answer[:EXCERPT_CHARS]}
    return None


def build_checkpoint(job, answer, event_range, evidence_refs):
    summary = context_entry(job["id"], job["input"], answer)
    if summary is None:
        raise ValueError("missing summary")
    config = job["config"] or {}
    workflow = config.get("workflow") or {}
    task_path = "/api/research/tasks/" + job["id"]
    return {
        "formatVersion": CHECKPOINT_VERSION, "sessionId": job["sessionId"], "runNumber": job["runNumber"],
        "runId": job["id"], "symbol": job["input"].get("symbol"), "mode": job["input"].get("mode"),
        "summary": summary, "eventRange": event_range,
        "versions": {"engine": config.get("engineVersion"), "workflow": workflow.get("id"),
                     "workflowVersion": workflow.get("version")},
        "references": {"input": task_path, "report": task_path + "/report", "events": task_path + "/events",
                       "evidence": task_path + "/evidence", "tools": evidence_refs},
    }


def encode_checkpoint(payload):
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return raw, hashlib.sha256(raw.encode("utf-8")).hexdigest()


def decode_checkpoint(raw, digest, job):
    if not isinstance(raw, str) or hashlib.sha256(raw.encode("utf-8")).hexdigest() != digest:
        return None
    try:
        payload = json.loads(raw)
        summary = payload["summary"]
        if (payload["formatVersion"] == CHECKPOINT_VERSION and payload["sessionId"] == job["sessionId"]
                and payload["runNumber"] == job["runNumber"] and payload["runId"] == job["id"]
                and payload["symbol"] == job["input"].get("symbol") and payload["mode"] == job["input"].get("mode")
                and summary == context_entry(job["id"], job["input"], summary["answer"]) and summary["answer"]
                and isinstance(payload["eventRange"], dict) and isinstance(payload["references"], dict)):
            return payload
    except (ValueError, KeyError, TypeError, RecursionError):
        pass
    return None
