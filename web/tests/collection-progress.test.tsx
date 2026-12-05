import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
  type CollectionGroup,
  GroupProgress,
  progressPath,
  StockProgress,
} from "../src/CollectionProgressMonitor";
import { collectionFilter, collectionHref } from "../src/collection-route";
import { DailyCollectionMonitor } from "../src/DailyCollectionMonitor";
import ServiceMetricsMonitor from "../src/ServiceMetricsMonitor";

const minute: CollectionGroup = {
  dataset: "minute",
  tradeDate: "2026-12-02",
  source: "fixture",
  asOf: "2026-12-02T10:00:05+08:00",
  phase: "intraday",
  feedState: "running",
  expected: 60,
  succeeded: 59,
  failed: 1,
  startedAt: "2026-12-02T09:31:02+08:00",
  finishedAt: null,
  elapsedMs: 1_743_000,
  matchedSymbols: 2,
  rows: [
    {
      symbol: "601398.SH",
      state: "failed",
      reason: "minute_gap",
      expected: 30,
      succeeded: 29,
      failed: 1,
      stored: 29,
      latestMinute: "10:00",
      firstMissingMinute: "09:58",
      startedAt: "2026-12-02T09:31:02+08:00",
      finishedAt: null,
      elapsedMs: 1_743_000,
      attemptCount: 1,
      attempts: [
        {
          api: "rt_min",
          round: "closed",
          slot: "10:00",
          accountAlias: "test",
          startedAt: "2026-12-02T10:00:02+08:00",
          finishedAt: "2026-12-02T10:00:04+08:00",
          elapsedMs: 2000,
          outcome: "ok",
          traceId: null,
        },
      ],
    },
  ],
};
test("the service runtime page also mounts all four collection monitors", () => {
  const html = renderToStaticMarkup(<ServiceMetricsMonitor />);
  for (const label of ["系统运行指标", "行情采集监控", "日线", "复权因子", "停复牌", "盘中 1 分钟"]) {
    expect(html).toContain(label);
  }
});
test("only the selected group requests stock rows and scopes the search and page", () => {
  const filter = {
    date: "2026-12-02",
    dataset: "minute" as const,
    symbol: "601398.SH",
    result: "failed" as const,
    offset: 20,
  };
  expect(progressPath("daily", filter)).toEndWith("dataset=daily&offset=0&limit=0");
  expect(progressPath("minute", filter)).toEndWith(
    "dataset=minute&offset=20&limit=20&symbol=601398.SH&result=failed",
  );
});
test("shared filters open the requested date, dataset and stock including from the dashboard", () => {
  const filter = {
    date: "2026-12-02",
    dataset: "minute" as const,
    symbol: "601398.SH",
    result: "unspecified",
  };
  const hash = collectionHref({ ...filter, result: "unfinished" });
  expect(collectionFilter(hash, "2026-12-05")).toEqual({ ...filter, result: "unfinished" });
  const html = renderToStaticMarkup(<ServiceMetricsMonitor hash={hash} />);
  expect(html).toContain("盘中 1 分钟 · 逐股明细");
  expect(html).toContain('value="601398.SH"');
  expect(html).toContain('value="2026-12-02"');
  expect(renderToStaticMarkup(<DailyCollectionMonitor />)).toContain("#view=service-metrics&amp;date=");
});
test("invalid hash parameters degrade separately to valid defaults", () => {
  const today = "2026-12-05";
  expect(
    collectionFilter(
      "#view=service-metrics&date=2026-02-30&dataset=constructor&symbol=%2A&result=bogus",
      today,
    ),
  ).toEqual({ date: today, dataset: "daily", symbol: "", result: "all" });
  expect(collectionFilter("#view=service-metrics&date=2027-01-01&symbol=601398.sh", today).symbol).toBe(
    "601398.SH",
  );
  expect(collectionFilter("#view=service-metrics&date=2027-01-01", today).date).toBe(today);
});
test("minute coverage stays distinct from a terminal request that left a stock minute missing", () => {
  const card = renderToStaticMarkup(<GroupProgress report={minute} />);
  expect(card).toContain("已覆盖 59 / 60");
  expect(card).toContain("98.33%");
  const html = renderToStaticMarkup(<StockProgress report={minute} />);
  expect(html).toContain("全组已结束 60 / 60");
  expect(html).toContain("29 / 30");
  expect(html).toContain("最新已收 10:00");
  expect(html).toContain("首个缺口 09:58");
  expect(html).toContain("已到期的分钟行情仍有缺口");
  expect(html).toContain("09:31:02");
  expect(html).toContain("29 分 3 秒");
  expect(html).toContain("1 次执行");
});
test("expired readings preserve unknown values without a zero percent progress bar", () => {
  const card = renderToStaticMarkup(
    <GroupProgress report={{ ...minute, phase: "expired", succeeded: null, failed: null }} />,
  );
  expect(card).toContain("已覆盖 — / 60");
  expect(card).toContain("历史分钟监控记录不可用");
  expect(card).not.toContain("<progress");
  expect(card).not.toContain("0%");
});
test("registered polling demand stays distinct from received quotes and displayed stock filters", () => {
  const html = renderToStaticMarkup(
    <StockProgress
      report={{
        ...minute,
        pollingPlan: {
          scope: "all",
          configuredStocks: null,
          listedStocks: 5582,
          openStocks: 5225,
          unknownCalendarStocks: 357,
          mode: "disabled",
          api: "rt_min",
          batchSize: 100,
          accounts: 3,
          quotaGroups: 2,
          workers: 4,
          requestsPerRound: 54,
          requestsPerDay: 12960,
          minuteCeiling: 65,
          dayCeiling: 18000,
          assessment: "calendar_incomplete",
          venues: [{ exchange: "BSE", calendar: "unknown", listedStocks: 357, requestsPerRound: null }],
        },
      }}
    />,
  );
  for (const label of [
    "分钟轮询配置与额度",
    "自动采集已关闭",
    "5,225",
    "12,960",
    "18,000",
    "北交所",
    "待核实",
  ]) {
    expect(html).toContain(label);
  }
});
test("an imported daily bar can exist before a stock has ever been collected", () => {
  const daily: CollectionGroup = {
    ...minute,
    dataset: "daily",
    phase: "due",
    expected: 1,
    succeeded: 0,
    failed: 0,
    rows: [
      {
        ...minute.rows[0],
        state: "unplanned",
        reason: "not_scheduled",
        expected: 1,
        succeeded: 0,
        failed: 0,
        stored: 1,
        startedAt: null,
        finishedAt: null,
        elapsedMs: null,
        attemptCount: 0,
        attempts: [],
      },
    ],
  };
  const html = renderToStaticMarkup(<StockProgress report={daily} />);
  expect(html).toContain("尚未排期");
  expect(html).toContain("全组已结束 0 / 1");
  expect(html).toContain("<td>1</td><td>—</td><td>—</td><td>—</td>");
  expect(html).toContain("暂无执行");
});
