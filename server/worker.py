"""Two supervised runner slots, shared across processes by the database lease protocol."""
import json
from contextlib import contextmanager, suppress
import logging
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
from threading import Event, Lock, Thread
import time

from sqlalchemy.exc import SQLAlchemyError

from .comparisons import load_comparison
from .log_capture import capture_logging
from .process_logs import process_stderr
from .runtime_logs import RuntimeLogs, resolve_log_path
from .store import Store

ROOT = Path(__file__).resolve().parents[1]
logger = logging.getLogger("server.worker")
POLL_SECONDS = 0.4
INCOMPLETE_REPORT = "研究进程中断，未生成完整报告。"


def database_url():
    if url := os.getenv("RESEARCH_DATABASE_URL"):
        return url
    directory = ROOT / ".research"
    directory.mkdir(exist_ok=True)
    try:
        url = (directory / "database-url").read_text(encoding="utf-8-sig").strip()
    except FileNotFoundError:
        return f"sqlite:///{(directory / 'console.sqlite3').as_posix()}"
    if not url:
        raise ValueError(".research/database-url 为空，请填写数据库连接地址。")
    return url


def worker_command(script="src/web/worker.ts"):
    local = ROOT / "node_modules" / "bun" / "bin" / "bun.exe"
    runtime = str(local) if local.is_file() else shutil.which("bun")
    if not runtime:
        raise RuntimeError("找不到 Bun。请在仓库根目录执行 npm ci。")
    return [runtime, str(ROOT / script)]


def public_error(message):
    for key, secret in os.environ.items():
        if secret and (key.endswith(("_TOKEN", "_API_KEY", "_PASSWORD")) or key == "RESEARCH_DATABASE_URL"):
            message = message.replace(secret, "***")
    return message[:1000]


def stop_child(child):
    if child.poll() is not None:
        return
    child.terminate()
    try:
        child.wait(timeout=2)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def failure_message(result, exception):
    if isinstance(exception, SQLAlchemyError):
        return "研究任务失败：数据库操作异常"
    if isinstance(exception, (json.JSONDecodeError, UnicodeDecodeError, KeyError, TypeError)):
        return "研究任务失败：执行器输出格式无效"
    if isinstance(exception, OSError):
        return "研究任务失败：执行进程读写异常"
    event = (result.get("final_event") or {}).get("event", {})
    detail = event.get("error")
    kind = detail.get("kind") if isinstance(detail, dict) else None
    if kind == "auth":
        return "研究任务失败：模型认证失败"
    if kind == "rate_limited":
        return "研究任务失败：模型调用受限"
    if kind in ("provider", "context"):
        return "研究任务失败：模型服务异常"
    if isinstance(kind, str) and kind.startswith("data_"):
        return "研究任务失败：数据源异常"
    if kind == "no_report" or result.get("error") == INCOMPLETE_REPORT:
        return "研究任务失败：执行器未生成完整报告"
    return "研究任务失败：研究执行异常"


class Workers:
    def __init__(self, store, command=worker_command, logs=None):
        self.store = store
        self.command = command
        self.logs = logs
        self.poll_lock = Lock()
        self.poll_failed = False
        self.closing = Event()
        self.last_ok = time.monotonic()
        self.threads = [Thread(target=self._poll, name=f"research-slot-{n}") for n in range(2)]
        for thread in self.threads:
            thread.start()

    def _log(self, level, message, task_id=None, exc_info=None):
        logger.log(logging.getLevelName(level), message, extra={"task_id": task_id}, exc_info=exc_info)

    def _poll_health(self, failed):
        with self.poll_lock:
            if self.poll_failed == failed:
                return
            self.poll_failed = failed
            if failed:
                self._log("WARNING", "研究任务队列查询失败，稍后重试", exc_info=True)
            else:
                self._log("INFO", "研究任务队列查询已恢复")

    def _poll(self):
        while not self.closing.is_set():
            try:
                job = self.store.claim()
            except SQLAlchemyError:
                self._poll_health(True)
            else:
                self._poll_health(False)
                self.last_ok = time.monotonic()
                if job is not None:
                    try:
                        self._run(job)
                        continue
                    except SQLAlchemyError:
                        # _run already logged the failed commit before releasing the slot.
                        pass
            self.closing.wait(POLL_SECONDS)

    def _watch(self, job, child, done):
        # A blocked/quiet model may produce no stdout for minutes. Cancellation and leases must still work.
        while not done.is_set():
            try:
                status = self.store.heartbeat(job["id"], job["lease"])
                self.last_ok = time.monotonic()
            except SQLAlchemyError:
                status = None
                self._log("WARNING", "研究任务续租时数据库不可用，正在停止执行", job["id"], exc_info=True)
            if self.closing.is_set() or status != "running":
                stop_child(child)
                return
            done.wait(POLL_SECONDS)

    @contextmanager
    def _child(self, job):
        with process_stderr(self.logs, "research.engine", job["id"]) as stderr:
            with self._supervised_process(job, stderr) as child:
                yield child

    @contextmanager
    def _supervised_process(self, job, stderr):
        command = self.command()
        if job["input"]["mode"] == "offline" and "--no-env-file" not in command:
            # The synthetic worker also runs without access to the live credential file.
            command = [command[0], "--no-env-file", *command[1:]]
        child = subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=stderr, env={**os.environ, "RESEARCH_PYTHON": sys.executable,
                                                     "RESEARCH_SESSION_ID": job.get("sessionId") or "",
                                                     "RESEARCH_RUN_ID": job["id"],
                                                     "RESEARCH_AS_OF": job["input"]["date"],
                                                     "RESEARCH_PROPOSAL_LEASE": job["lease"],
                                                     "RESEARCH_SUPERVISED": "1", "RESEARCH_LOG_STDERR": "1"})
        done = Event()
        watcher = Thread(target=self._watch, args=(job, child, done))
        watcher.start()
        try:
            if self.closing.is_set() or self.store.heartbeat(job["id"], job["lease"]) != "running":
                raise RuntimeError("研究执行已停止。")
            payload = {**job["input"], "config": job["config"]}
            from .research_materials import read_run_materials
            material_archive = read_run_materials(self.store, job["sessionId"], job["id"])
            if material_archive["coverage"] == "captured":
                payload["materials"] = [{"id": m["id"], "version": m["version"], "text": m["content"]}
                                        for m in material_archive["materials"]]
            if payload.get("automaticEventId"):
                from .automatic_research import run_trigger
                payload["automaticTrigger"] = run_trigger(self.store, job["sessionId"], job["id"])
            if cockpit_id := payload.get("cockpitSnapshotId"):
                from .cockpit_archive import evidence
                payload["cockpitSnapshot"] = evidence(self.store, cockpit_id)
            if payload.get("frameworkInstanceIds"):
                from .framework_instances import run_frameworks
                payload["frameworkSnapshots"] = run_frameworks(self.store, job["sessionId"], job["id"])["frameworks"]
            if payload.get("automaticTrigger") or payload.get("frameworkSnapshots"):
                from .framework_instances import frozen_rotation
                packet = frozen_rotation(self.store, payload.get("automaticTrigger"), payload.get("frameworkSnapshots", []))
                if packet is not None:
                    payload["frozenRotation"] = packet
            if payload.get("automaticTrigger"):
                from .framework_instances import frozen_disclosure
                packet = frozen_disclosure(self.store, payload["automaticTrigger"], payload.get("frameworkSnapshots", []))
                if packet is not None:
                    payload["frozenDisclosure"] = packet
            if job.get("runNumber", 1) > 1:
                payload["sessionContext"] = self.store.session_context(job["id"])
            if comparison_id := payload.get("comparisonId"):
                payload["comparison"] = load_comparison(self.store, comparison_id)
            if market_id := payload.get("marketId"):
                payload["market"] = self.store.load_market(market_id)
            child.stdin.write(json.dumps(payload, ensure_ascii=False).encode() + b"\n")
            child.stdin.flush()  # EOF lets the Bun child detect a crashed supervisor.
            yield child
        finally:
            done.set()
            watcher.join()
            stop_child(child)
            with suppress(BrokenPipeError, OSError):
                child.stdin.close()
            child.stdout.close()

    def _read_result(self, job, child):
        report = error = final_event = None
        for line in child.stdout:
            frame = json.loads(line)
            report = frame.get("report", report)
            error = frame.get("error", error)
            envelope = frame.get("event")
            if envelope is not None:
                if envelope["event"]["type"] in ("turn.completed", "turn.failed", "turn.cancelled"):
                    final_event = envelope
                elif not self.store.event(job["id"], job["lease"], envelope,
                                          frame.get("series"), frame.get("table"), frame.get("comparison"),
                                          frame.get("market"), frame.get("extension")):
                    raise RuntimeError("执行已取消或租约已失效。")
        if child.wait() or report is None or error:
            return {"error": public_error(error or INCOMPLETE_REPORT), "final_event": final_event}
        return {"report": report, "final_event": final_event}

    def _run(self, job):
        task_id = job["id"]
        self._log("INFO", "研究任务已领取，开始执行", task_id)
        exception = None
        try:
            with self._child(job) as child:
                result = self._read_result(job, child)
        except Exception as exc:
            exception = exc
            result = {"error": public_error(str(exc))}
        # Only the owner can end a lease, after the child has actually exited.
        try:
            status = self.store.finish_status(task_id, job["lease"], **result)
        except SQLAlchemyError:
            self._log("ERROR", "研究任务终态写入失败", task_id, exc_info=True)
            raise
        if status == "failed":
            self._log("ERROR", failure_message(result, exception), task_id, exc_info=exception)
        elif status == "succeeded":
            self._log("INFO", "研究任务已完成", task_id)
        elif status == "cancelled":
            self._log("INFO", "研究任务已取消", task_id)
        else:
            self._log("WARNING", "研究任务租约已失效，本次结果未写入", task_id)

    def close(self):
        self.closing.set()
        for thread in self.threads:
            thread.join()


def main():
    stop = Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    url = database_url()
    logs = RuntimeLogs(resolve_log_path(url))
    with capture_logging(logs, source="worker"):
        try:
            store = Store(url)
        except SQLAlchemyError:
            logger.exception("研究数据库连接失败")
            raise
        workers = Workers(store, logs=logs)
        logger.info("独立研究执行器已启动")
        heartbeat_file = os.getenv("RESEARCH_WORKER_HEARTBEAT_FILE")
        try:
            while not stop.is_set():
                if not all(thread.is_alive() for thread in workers.threads):
                    raise RuntimeError("研究执行线程已停止。")
                if heartbeat_file and time.monotonic() - workers.last_ok < 10:
                    Path(heartbeat_file).touch()
                stop.wait(5)
        finally:
            workers.close()
            logger.info("独立研究执行器已停止")
            store.db.dispose()


if __name__ == "__main__":
    main()
