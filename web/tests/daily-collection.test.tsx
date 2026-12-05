import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { type DailyCollectionReport, DailyCollectionResults } from "../src/DailyCollectionMonitor";

const base = {
  expected: 2,
  stored: 0,
  complete: 0,
  noEvent: 0,
  suspended: 0,
  missing: 0,
  pending: 0,
  running: 0,
  failed: 0,
  blocked: 0,
  unplanned: 0,
  unverified: 0,
  issues: [],
};
const report: DailyCollectionReport = {
  tradeDate: "2026-12-02",
  asOf: "2026-12-02T16:12:14+08:00",
  source: "fixture",
  cutoff: "16:05",
  phase: "due",
  feedState: "running",
  exchanges: [{ exchange: "SSE", calendar: "open", targetSymbols: 2 }],
  datasets: [
    { ...base, dataset: "daily", stored: 2, complete: 2 },
    {
      ...base,
      dataset: "adj_factor",
      complete: 1,
      stored: 1,
      failed: 1,
      issues: [
        {
          symbol: "601398.SH",
          state: "failed",
          reason: "attempt_limit",
          traceId: "0123456789abcdef0123456789abcdef",
        },
      ],
    },
    { ...base, dataset: "suspend_d", complete: 2, noEvent: 2 },
  ],
};

test("daily monitoring separates successful empty suspension checks from missing or failed collections", () => {
  const html = renderToStaticMarkup(<DailyCollectionResults report={report} />);
  const rows = [...html.matchAll(/<tr>(<th scope="row">.*?)<\/tr>/gs)].map((match) => match[1]);
  expect(rows).toHaveLength(3);
  expect(rows[0]).toContain("日线</th><td>2 / 2</td><td>2</td>");
  expect(rows[1]).toContain("复权因子</th><td>1 / 2</td><td>1</td>");
  expect(rows[2]).toContain("停复牌<small>已查无事件 2 只</small></th><td>2 / 2</td><td>0</td>");
  expect(html).toContain("股票池 2 只");
  expect(html).toContain("#view=monitor&amp;symbol=601398.SH");
  expect(html).toContain("达到重试上限");
  expect(html).toContain("0123456789abcdef0123456789abcdef");
});

test("calendar and feed warnings remain visible when no daily tasks have run", () => {
  const html = renderToStaticMarkup(
    <DailyCollectionResults
      report={{
        ...report,
        feedState: "disabled",
        phase: "calendar_unknown",
        exchanges: [{ exchange: "SSE", calendar: "unknown", targetSymbols: 1 }],
        datasets: report.datasets.map((row) => ({ ...base, dataset: row.dataset, expected: 0 })),
      }}
    />,
  );
  expect(html).toContain("自动采集已关闭");
  expect(html).toContain("应采数仅计入已确认开市的交易所");
  expect(html).toContain("股票池 1 只");
  expect(html).not.toContain("已查无事件");
  expect(html).not.toContain("查看待处理股票");
  expect(html).not.toContain("Trace ID");
});
