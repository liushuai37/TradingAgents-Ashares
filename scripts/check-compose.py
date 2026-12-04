"""Run the offline console acceptance check in its own Compose project and volumes."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
from time import monotonic, sleep
from urllib.error import URLError
from urllib.request import Request, urlopen
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]
SAMPLE = {"symbol": "600519.SH", "date": "2026-11-20", "question": "汇总样本日线并列出证据", "mode": "offline"}


def request(base, path, body=None, key=None):
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Idempotency-Key"] = key
    data = None if body is None else json.dumps(body).encode()
    with urlopen(Request(base + path, data=data, headers=headers), timeout=10) as response:
        return json.load(response)


def eventually(probe, timeout=90):
    deadline = monotonic() + timeout
    while monotonic() < deadline:
        try:
            if value := probe():
                return value
        except (URLError, TimeoutError, ConnectionResetError):
            pass
        sleep(0.25)
    raise TimeoutError("Timed out waiting for the isolated console")


def verify(base, start_workers, restart):
    tasks = "/api/research/tasks"
    jobs = [request(base, tasks, SAMPLE, f"offline-{index}") for index in range(4)]
    assert all(job["status"] == "queued" for job in jobs)
    path = f"{tasks}/{jobs[0]['id']}"
    assert request(base, path + "/cancel", {})["status"] == "cancelled"
    retry = request(base, path + "/retry", {}, "retry-once")
    assert retry["retryOf"] == jobs[0]["id"]
    assert request(base, path + "/retry", {}, "retry-once")["id"] == retry["id"]
    start_workers()
    for job in [*jobs[1:], retry]:
        job_path = f"{tasks}/{job['id']}"
        eventually(lambda: request(base, job_path)["status"] in ("failed", "succeeded", "cancelled"))
        assert request(base, job_path)["status"] == "succeeded"
    result = f"{tasks}/{retry['id']}"
    report = request(base, result + "/report")
    evidence = request(base, result + "/evidence")
    assert report["sources"] and evidence["series"]
    filtered = request(base, tasks + "?symbol=600519.SH&status=succeeded")
    assert {item["id"] for item in filtered["tasks"]} == {j["id"] for j in [*jobs[1:], retry]}
    new_base = restart()
    assert eventually(lambda: request(new_base, result + "/report")) == report
    assert request(new_base, result + "/evidence") == evidence
    assert request(new_base, path)["status"] == "cancelled"
    print("Verified queued offline work, idempotent retry, filtering, reports and persistence after restart.")


def main():
    project = f"ashare-check-{uuid4().hex[:12]}"
    with tempfile.TemporaryDirectory() as directory:
        empty_env = Path(directory) / ".env"
        empty_env.touch()
        env = {**os.environ, "RESEARCH_RUNTIME_ENV_FILE": str(empty_env), "RESEARCH_WEB_PORT": "0"}
        command = ["docker", "compose", "--env-file", str(empty_env), "-p", project, "-f", str(ROOT / "compose.yaml")]

        def compose(*args, capture=False):
            return subprocess.run([*command, *args], env=env, cwd=ROOT, check=True, text=True,
                                  stdout=subprocess.PIPE if capture else None).stdout

        def endpoint():
            return "http://" + compose("port", "api", "8000", capture=True).strip()

        def restart():
            compose("down")
            compose("up", "-d", "--wait", "--no-build")
            return endpoint()

        try:
            compose("up", "--build", "-d", "--wait", "api")
            verify(endpoint(), lambda: compose("up", "--no-build", "-d", "--wait", "--scale", "worker=2"), restart)
        finally:
            compose("down", "--volumes", "--remove-orphans")


if __name__ == "__main__":
    main()
