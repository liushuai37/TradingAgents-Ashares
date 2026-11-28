"""Publish one point-in-time industry reminder ahead of each Shanghai session."""
import asyncio
from datetime import date, datetime, time, timedelta, timezone
import logging

from fastapi import HTTPException

from .rotation_watch import build_rotation_watch
from .rotation_watch_store import get_watch_report, load_watch_history, save_watch_report

SHANGHAI = timezone(timedelta(hours=8))
PUBLISH_TIME = time(18, 45)
RETRY_DELAY = timedelta(minutes=15)
logger = logging.getLogger(__name__)


def now_shanghai():
    return datetime.now(SHANGHAI)


def session_time(session, hour, minute):
    return datetime.combine(date.fromisoformat(session), time(hour, minute), SHANGHAI)


class WatchWait(Exception):
    def __init__(self, message, retry_at):
        super().__init__(message)
        self.retry_at = retry_at


def missing_days(history, calendar):
    # The store normalizes finite values and preserves nulls for missing quotations.
    complete = {day["date"] for day in history["days"]
                if len(day["pct"]) == 31 and None not in day["pct"]}
    return [day for day in calendar if day not in complete]


def reconcile_alerts(industries, prior_industries, *, consecutive=True):
    """A moving annual average may rise above, or fall past, yesterday's threshold."""
    previous = {row["code"]: row for row in prior_industries}
    for row in industries:
        earlier = previous.get(row["code"])
        if (row["status"] not in ("due", "overdue", "upcoming") or not earlier
                or earlier.get("lastEntry") != row["lastEntry"]):
            continue
        if earlier["status"] in ("due", "overdue"):
            row["status"] = "overdue"
        elif consecutive and earlier["status"] in ("upcoming", "in_rank") and row["status"] == "overdue":
            row["status"] = "due"


def prepare_reminder(store, cli, clock=now_shanghai):
    now = clock()
    today = now.date()
    as_of_limit = today if now.time() >= PUBLISH_TIME else today - timedelta(days=1)
    calendar = cli(["--watch-calendar", (today - timedelta(days=395)).isoformat(),
                    (today + timedelta(days=15)).isoformat()])["sessions"]
    past = [day for day in calendar if day <= as_of_limit.isoformat()]
    targets = [day for day in calendar if day > as_of_limit.isoformat()]
    if not past or not targets:
        raise WatchWait("交易日历尚未确认相邻的两个开市日。", now + RETRY_DELAY)
    as_of, target = past[-1], targets[0]
    opens_at = session_time(target, 9, 30)
    if now >= opens_at:
        raise WatchWait("本交易日已开盘，收盘行情更新后生成下一期提醒。",
                        session_time(target, PUBLISH_TIME.hour, PUBLISH_TIME.minute))
    existing = get_watch_report(store, target)
    if existing is not None:
        return existing

    start = (date.fromisoformat(as_of) - timedelta(days=364)).isoformat()
    expected = [day for day in past if start <= day]
    history = load_watch_history(store, start, as_of, known_by=today.isoformat())
    missing = missing_days(history, expected)
    if missing:
        market = cli(["--market", "rotation", "tushare", missing[0], missing[-1]],
                     max_bytes=8 * 1024 * 1024, timeout=180)
        store.save_market(market)
        history = load_watch_history(store, start, as_of, known_by=today.isoformat())
        missing = missing_days(history, expected)
    if missing or len(history["sectors"]) != 31:
        raise WatchWait(f"年度行情尚未齐备，缺少完整排名的交易日为 {len(missing)} 个。", now + RETRY_DELAY)
    report = build_rotation_watch(**history, as_of=as_of, next_session=target, expected_sessions=expected)
    prior = get_watch_report(store, as_of)
    last_known = prior or get_watch_report(store)
    if last_known and last_known["nextSession"] <= as_of:
        reconcile_alerts(report["industries"], last_known["industries"], consecutive=prior is not None)
    review = None
    if prior:
        in_rank = {row["code"] for row in report["industries"] if row["status"] == "in_rank"}
        review = {"session": as_of, "entries": [
            {"code": row["code"], "name": row["name"], "trigger": row["status"], "returned": row["code"] in in_rank}
            for row in prior["industries"] if row["status"] in ("due", "overdue")]}
    generated = clock()
    if generated >= opens_at:
        raise WatchWait("计算期间目标交易日已开盘，等待下一期收盘行情。",
                        session_time(target, PUBLISH_TIME.hour, PUBLISH_TIME.minute))
    report.update(generatedAt=generated.isoformat(timespec="seconds"), source="Tushare", previousReview=review)
    return save_watch_report(store, report)


class RotationWatchService:
    def __init__(self, store, cli, *, enabled=True, clock=now_shanghai):
        self.store = store
        self.cli = cli
        self.enabled = enabled
        self.clock = clock
        self.report = None
        self.refreshing = False
        self.message = ""
        self.failed = False
        self.wake = asyncio.Event()
        self.stopping = False

    def refresh(self):
        if self.enabled and not self.refreshing:
            self.wake.set()
        return self.status()

    def status(self):
        ready = self.report and self.clock() < session_time(self.report["nextSession"], 9, 30)
        if ready:
            state = "ready"
        elif self.report:
            state = "stale"
        else:
            state = "unavailable" if self.failed or not self.enabled else "pending"
        message = self.message
        if not self.enabled:
            message = "本服务已关闭回榜提醒自动更新。"
        elif not message and state == "stale":
            message = "此期观察日已开盘，下一期将在收盘行情更新后生成。"
        return {"state": state, "refreshing": self.refreshing or self.wake.is_set(),
                "message": message, "report": self.report}

    def stop(self):
        self.stopping = True
        self.wake.set()

    async def run(self):
        if not self.enabled:
            return
        next_check = self.clock()
        while not self.stopping:
            delay = (next_check - self.clock()).total_seconds()
            if delay > 0 and not self.wake.is_set():
                try:
                    # Recheck the wall clock after machine sleep or a clock correction.
                    await asyncio.wait_for(self.wake.wait(), min(delay, 60))
                except TimeoutError:
                    pass
                continue
            self.wake.clear()
            self.refreshing = True
            try:
                if self.report is None:
                    self.report = await asyncio.to_thread(get_watch_report, self.store)
                if not self.report or self.clock() >= session_time(self.report["nextSession"], 9, 30):
                    self.report = await asyncio.to_thread(prepare_reminder, self.store, self.cli, self.clock)
                    logger.info("行业回榜提醒已就绪，观察日 %s", self.report["nextSession"])
                self.message = ""
                self.failed = False
                next_check = session_time(self.report["nextSession"], PUBLISH_TIME.hour, PUBLISH_TIME.minute)
            except WatchWait as wait:
                self.message = str(wait)
                next_check = wait.retry_at
                self.failed = False
            except Exception as error:
                self.message = (str(error.detail) if isinstance(error, HTTPException)
                                else "读取回榜提醒所需的数据失败，请稍后重试。")
                self.failed = True
                logger.warning("行业回榜提醒暂未更新：%s", self.message)
                next_check = self.clock() + RETRY_DELAY
            finally:
                self.refreshing = False
