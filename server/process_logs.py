"""Drain service subprocess stderr while stdout remains available for the JSON protocol."""
from contextlib import contextmanager
import json
import os
import subprocess
from threading import Thread

MAX_LINE_BYTES = 32 * 1024
MAX_LINES = 200


def _drain(stream, logs, logger, task_id):
    count = 0
    with stream:
        while raw := stream.readline(MAX_LINE_BYTES + 1):
            oversized = len(raw) > MAX_LINE_BYTES
            if oversized:
                # Discard the whole long line; a truncated credential cannot be reliably masked.
                while not raw.endswith(b"\n") and raw:
                    raw = stream.readline(MAX_LINE_BYTES + 1)
            if count > MAX_LINES:
                continue
            text = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            if not text and not oversized:
                continue
            count += 1
            if count > MAX_LINES:
                level, message, trace = "WARNING", "本进程的日志超过条数上限，已省略后续输出。", None
            elif oversized:
                level, message, trace = "WARNING", "本进程输出了一条超长日志，内容已省略。", None
            else:
                level, message, trace = _decode_line(text, logger)
            try:
                logs.emit_log(level, "engine", logger, message, task_id=task_id, traceback=trace)
            except Exception:
                # Even with a failed log sink, keep draining so the subprocess can exit.
                continue


def _decode_line(text, logger):
    if text.startswith("{"):
        try:
            entry = json.loads(text)
        except (ValueError, RecursionError):
            entry = None
        if isinstance(entry, dict) and entry.get("logger") == logger and isinstance(entry.get("message"), str):
            level = entry.get("level")
            if level in ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"):
                return level, entry["message"], entry.get("traceback") if isinstance(entry.get("traceback"), str) else None
    return "WARNING", text, None


@contextmanager
def process_stderr(logs, logger, task_id=None):
    if logs is None:
        yield subprocess.DEVNULL
        return
    read_fd, write_fd = os.pipe()
    with os.fdopen(write_fd, "wb") as writer:
        thread = Thread(target=_drain, args=(os.fdopen(read_fd, "rb"), logs, logger, task_id),
                        name="service-stderr", daemon=True)
        thread.start()
        try:
            yield writer
        finally:
            writer.close()
            thread.join(timeout=3)
