"""Two supervised runner slots, shared across processes by the database lease protocol."""
import json
from contextlib import contextmanager, suppress
import logging
import os
from pathlib import Path
import shutil
import signal
import subprocess
from threading import Event, Thread
import time

from sqlalchemy.exc import SQLAlchemyError

from .comparisons import load_comparison
from .store import Store

ROOT = Path(__file__).resolve().parents[1]
POLL_SECONDS = 0.4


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


class Workers:
    def __init__(self, store, command=worker_command):
        self.store = store
        self.command = command
        self.closing = Event()
        self.last_ok = time.monotonic()
        self.threads = [Thread(target=self._poll, name=f"research-slot-{n}") for n in range(2)]
        for thread in self.threads:
            thread.start()

    def _poll(self):
        while not self.closing.is_set():
            try:
                job = self.store.claim()
                self.last_ok = time.monotonic()
                if job is not None:
                    self._run(job)
                    continue
            except SQLAlchemyError:
                logging.warning("研究任务数据库暂不可用，稍后重试")
            self.closing.wait(POLL_SECONDS)

    def _watch(self, job, child, done):
        # A blocked/quiet model may produce no stdout for minutes. Cancellation and leases must still work.
        while not done.is_set():
            try:
                status = self.store.heartbeat(job["id"], job["lease"])
                self.last_ok = time.monotonic()
            except SQLAlchemyError:
                status = None
            if self.closing.is_set() or status != "running":
                stop_child(child)
                return
            done.wait(POLL_SECONDS)

    @contextmanager
    def _child(self, job):
        command = self.command()
        if job["input"]["mode"] == "offline" and "--no-env-file" not in command:
            # The synthetic worker also runs without access to the live credential file.
            command = [command[0], "--no-env-file", *command[1:]]
        child = subprocess.Popen(command, cwd=ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                 stderr=subprocess.DEVNULL, env={**os.environ, "RESEARCH_SUPERVISED": "1"})
        done = Event()
        watcher = Thread(target=self._watch, args=(job, child, done))
        watcher.start()
        try:
            if self.closing.is_set() or self.store.heartbeat(job["id"], job["lease"]) != "running":
                raise RuntimeError("研究执行已停止。")
            payload = {**job["input"], "config": job["config"]}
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
            return {"error": public_error(error or "研究进程中断，未生成完整报告。"), "final_event": final_event}
        return {"report": report, "final_event": final_event}

    def _run(self, job):
        try:
            with self._child(job) as child:
                result = self._read_result(job, child)
        except Exception as exc:
            result = {"error": public_error(str(exc))}
        # Only the owner can end a lease, after the child has actually exited.
        self.store.finish(job["id"], job["lease"], **result)

    def close(self):
        self.closing.set()
        for thread in self.threads:
            thread.join()


def main():
    stop = Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    store = Store(database_url())
    workers = Workers(store)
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
        store.db.dispose()


if __name__ == "__main__":
    main()
