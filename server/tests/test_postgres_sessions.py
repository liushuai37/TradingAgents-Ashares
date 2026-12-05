"""Opt-in migration and accounting check on a fresh private PostgreSQL cluster."""
import os
from pathlib import Path
import secrets
import socket
import subprocess
import tempfile
import unittest
from datetime import date, datetime

from sqlalchemy import URL, create_engine

from server.cockpit_portfolio import portfolio_section
from server.market_collection import SHANGHAI
from server.portfolio import Fill, portfolio, record_fill
from server.portfolio_cash import CashMovement, record_movement
from server.store import Store


@unittest.skipUnless(os.environ.get("RESEARCH_TEST_PG_BIN"), "set RESEARCH_TEST_PG_BIN to PostgreSQL bin")
class PostgresSessions(unittest.TestCase):
    def test_migrate_resume_and_account(self):
        bin_dir = Path(os.environ["RESEARCH_TEST_PG_BIN"])
        suffix = ".exe" if os.name == "nt" else ""
        with tempfile.TemporaryDirectory(prefix="research-pg-") as folder:
            base = Path(folder)
            cluster = base / "data"
            secret = secrets.token_hex(20)
            password_file = base / "password"
            password_file.write_text(secret, encoding="ascii")
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            def pg(name, *args):
                # The postmaster may inherit pg_ctl's stdio on Windows. Keep it off files and pipes.
                output = subprocess.DEVNULL if name == "pg_ctl" else subprocess.PIPE
                result = subprocess.run([bin_dir / (name + suffix), *args], stdin=subprocess.DEVNULL,
                                        stdout=output, stderr=subprocess.STDOUT, timeout=50,
                                        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                self.assertEqual(result.returncode, 0, (result.stdout or b"pg_ctl failed").decode(errors="replace"))
            pg("initdb", "-D", cluster, "-U", "research_test", "-A", "scram-sha-256",
               "--pwfile", password_file, "--no-locale", "--encoding=UTF8", "--no-sync")
            pg("pg_ctl", "-D", cluster, "-l", base / "server.log", "-o", f"-h 127.0.0.1 -p {port}", "-w", "start")
            try:
                url = URL.create("postgresql+psycopg", username="research_test", password=secret,
                                 host="127.0.0.1", port=port, database="postgres")
                db = create_engine(url)
                try:
                    with db.begin() as conn:
                        conn.exec_driver_sql("CREATE TABLE research_tasks (id VARCHAR(36) PRIMARY KEY, "
                                             "status VARCHAR(12), input JSON, error TEXT, report JSON)")
                        conn.exec_driver_sql("INSERT INTO research_tasks VALUES ('legacy','succeeded',"
                                             """'{"symbol":"601398.SH","mode":"offline","date":"2026-12-01","question":"Q"}',"""
                                             """NULL,'{"parts":[{"kind":"paragraph","runs":[{"text":"A"}]}]}')""")
                finally:
                    db.dispose()
                store = Store(url)
                try:
                    legacy = store.task("legacy")
                    sid = legacy["sessionId"]
                    second = store.enqueue(dict(legacy["input"], question="Q2"), {}, session_id=sid)
                    self.assertEqual(store.session_context(second["id"])["runs"][0]["answer"], "A")
                    owner = store.claim()
                    report = {"parts": [{"kind": "paragraph", "runs": [{"text": "A2"}]}]}
                    self.assertTrue(store.finish(second["id"], owner["lease"], report=report))
                    self.assertEqual(store.run_checkpoint(sid, second["id"])["status"], "ready")
                    record_movement(store, "opening", CashMovement(mode="offline", date="2026-11-30",
                                    amount=1000, kind="opening", note="test"))
                    for strategy, price in [("策略一", 5), ("策略二", 7)]:
                        fill = Fill(mode="offline", symbol="601398.SH", strategy=strategy, date="2026-12-01",
                                    time="10:00", price=price, quantity=10, fees=0, side="buy", judgment="test")
                        record_fill(store, strategy, fill)
                finally:
                    store.db.dispose()
                reopened = Store(url)
                try:
                    self.assertEqual(reopened.session(sid)["runCount"], 2)
                    result = portfolio(reopened, "offline", date(2026, 12, 2))
                    self.assertEqual(result["account"]["cash"], 880)
                    self.assertEqual([p["cost"] for p in result["strategyPositions"]], [50, 70])
                    desk = portfolio_section(reopened, "offline", datetime.now(SHANGHAI).date())
                    self.assertEqual(desk["account"]["cash"], 880)
                    self.assertEqual(desk["holdings"][0]["quantity"], 20)
                    self.assertIn(second["id"], [e["runId"] for e in desk["events"] if e["kind"] == "report"])
                finally:
                    reopened.db.dispose()
            finally:
                pg("pg_ctl", "-D", cluster, "-m", "fast", "-w", "stop")
