import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from email import policy
from email.parser import BytesParser
from pathlib import Path
import os
import socketserver
import tempfile
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from sqlalchemy import func, select, update

from server.research_notifications import (
    _claim, deliver_one, enqueue_report_notification, mail_config, monitor_notifications, notifications, outbox,
)
from server.store import Store, tasks


class SMTPPeer(socketserver.StreamRequestHandler):
    def handle(self):
        self.wfile.write(b"220 localhost test smtp\r\n")
        while line := self.rfile.readline():
            cmd = line.split()[0].upper()
            if cmd == b"DATA":
                self.wfile.write(b"354 send message\r\n")
                lines = []
                while line := self.rfile.readline():
                    if line == b".\r\n":
                        break
                    lines.append(line)
                self.server.received.append(BytesParser(policy=policy.default).parsebytes(b"".join(lines)))
                if self.server.reject:
                    self.server.reject = False
                    self.wfile.write(b"451 private diagnostic example@invalid.test\r\n")
                    continue
            if cmd == b"QUIT":
                self.wfile.write(b"221 bye\r\n")
                return
            self.wfile.write(b"250 localhost\r\n")


@contextmanager
def local_mailbox(reject=False):
    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), SMTPPeer) as smtp:
        smtp.received = []
        smtp.reject = reject
        thread = threading.Thread(target=smtp.serve_forever, kwargs={"poll_interval": 0.02})
        thread.start()
        try:
            cfg = dict(RESEARCH_SMTP_ENABLED="1", RESEARCH_SMTP_HOST="127.0.0.1",
                       RESEARCH_SMTP_PORT=str(smtp.server_address[1]), RESEARCH_SMTP_SECURITY="local",
                       RESEARCH_SMTP_FROM="desk@example.test", RESEARCH_SMTP_TO="reader@example.test",
                       RESEARCH_SMTP_USERNAME="", RESEARCH_SMTP_PASSWORD="")
            with patch.dict(os.environ, cfg):
                yield smtp
        finally:
            smtp.shutdown()
            thread.join()


class ReportNotificationsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.url = "sqlite:///" + (Path(temp.name) / "queue.db").as_posix()
        self.store = Store(self.url)
        self.addCleanup(self.store.db.dispose)
        self.input = {"symbol": "601398.SH", "mode": "offline", "date": "2026-12-02", "question": "核对信号"}
        self.report = {"text": "本次观察含 240 根工行分钟线。"}
        self.request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(store=self.store)))

    def submit(self):
        run_id = self.store.enqueue(self.input, {})["id"]
        with self.store._write() as conn:
            enqueue_report_notification(conn, run_id, "rule")
            enqueue_report_notification(conn, run_id, "rule")
        return run_id

    def finish(self, run_id):
        claimed = self.store.claim()
        self.assertEqual(claimed["id"], run_id)
        self.assertTrue(self.store.finish(run_id, claimed["lease"], report=self.report))

    def status(self, run_id):
        data = notifications(self.request, runId=run_id, limit=25, offset=0)
        self.assertEqual(len(data["notifications"]), 1)
        return data["notifications"][0]

    def test_ready_report_is_sent_once_after_commit_and_restart(self):
        with local_mailbox() as smtp:
            run_id = self.submit()
            state, cfg = mail_config()
            self.assertEqual(state, "ready")
            self.assertFalse(deliver_one(self.store, cfg))
            self.assertEqual(self.status(run_id)["status"], "waiting_report")
            self.finish(run_id)
            reopened = Store(self.url)
            self.addCleanup(reopened.db.dispose)
            with ThreadPoolExecutor(max_workers=2) as pool:
                result = list(pool.map(lambda db: deliver_one(db, cfg), (reopened, self.store)))
            self.assertCountEqual(result, (True, False))
            msg, = smtp.received
            self.assertIn("601398.SH", str(msg["Subject"]))
            self.assertEqual(msg["To"], "reader@example.test")
            self.assertIn(self.report["text"], msg.get_content())
            self.assertIn("task=" + run_id + "&view=report", msg.get_content())
            delivery = self.status(run_id)
            self.assertEqual((delivery["status"], delivery["attempts"]), ("sent", 1))
            self.assertIsNotNone(delivery["deliveredAt"])
            with self.store.db.connect() as conn:
                self.assertEqual(conn.scalar(select(func.count()).select_from(tasks)), 1)

    def test_transient_failure_retries_the_same_message_without_research_reexecution(self):
        with local_mailbox(reject=True) as smtp:
            run_id = self.submit()
            self.finish(run_id)
            _, cfg = mail_config()
            self.assertTrue(deliver_one(self.store, cfg))
            failed = self.status(run_id)
            self.assertEqual(failed["error"], "SMTPDataError (451)")
            self.assertEqual((failed["status"], failed["runStatus"]), ("retry", "succeeded"))
            self.assertGreater(failed["nextAttemptAt"], failed["lastAttemptAt"])
            self.assertFalse(deliver_one(self.store, cfg))
            with self.store._write() as conn:
                conn.execute(update(outbox).where(outbox.c.run_id == run_id).values(next_attempt=0))
            self.assertTrue(deliver_one(self.store, cfg))
            self.assertEqual([m["Message-ID"] for m in smtp.received], [smtp.received[0]["Message-ID"]] * 2)
            self.assertEqual(self.status(run_id)["attempts"], 2)
            self.assertEqual(self.store.report(run_id), self.report)

    def test_disabled_and_cancelled_reports_never_deliver(self):
        with patch.dict(os.environ, RESEARCH_SMTP_ENABLED="0"):
            disabled = self.submit()
        with local_mailbox() as smtp:
            self.finish(disabled)
            cancelled = self.submit()
            self.store.cancel(cancelled)
            self.assertFalse(deliver_one(self.store, mail_config()[1]))
            self.assertEqual(self.status(disabled)["status"], "disabled")
            self.assertEqual(self.status(cancelled)["status"], "no_report")
            self.assertFalse(smtp.received)

    def test_worker_restart_recovers_only_an_expired_claim(self):
        with local_mailbox() as smtp:
            run_id = self.submit()
            self.finish(run_id)
            old = _claim(self.store)
            self.assertEqual(old["status"], "sending")
            reopened = Store(self.url)
            self.addCleanup(reopened.db.dispose)
            _, cfg = mail_config()
            self.assertFalse(deliver_one(reopened, cfg))
            with self.store._write() as conn:
                conn.execute(update(outbox).where(outbox.c.run_id == run_id).values(next_attempt=0))
            self.assertTrue(deliver_one(reopened, cfg))
            self.assertEqual(len(smtp.received), 1)
            self.assertEqual((self.status(run_id)["attempts"], self.status(run_id)["status"]), (2, "sent"))

    def test_loopback_monitor_start_and_stop(self):
        async def run():
            stop = asyncio.Event()
            task = asyncio.create_task(monitor_notifications(self.store, stop))
            try:
                for _ in range(100):
                    if self.status(run_id)["status"] == "sent":
                        break
                    await asyncio.sleep(0.02)
                self.assertEqual(self.status(run_id)["status"], "sent")
            finally:
                stop.set()
                await task
        with local_mailbox():
            run_id = self.submit()
            self.finish(run_id)
            asyncio.run(run())

    def test_invalid_configuration_is_safe_and_public_settings_hide_destination(self):
        with local_mailbox():
            for settings in ({"RESEARCH_SMTP_HOST": "192.0.2.1"},
                             {"RESEARCH_SMTP_TO": "also@example.test,other@example.test"},
                             {"RESEARCH_SMTP_PORT": "-1"}, {"RESEARCH_SMTP_TO": "a\r\nBcc:b"},
                             {"RESEARCH_SMTP_TO": "@"}, {"RESEARCH_SMTP_FROM": "a@["}):
                with patch.dict(os.environ, settings):
                    self.assertEqual(mail_config(), ("configuration_required", None))
            response = notifications(self.request, ruleId="empty", limit=25, offset=0)
            self.assertEqual(response, {"configuration": "ready", "notifications": [], "nextOffset": None})
