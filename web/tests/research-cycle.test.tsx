import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { CycleMetrics } from "../src/cycle/CycleEvidence";
import { cycleHref, followups, type CycleRun, type Decision, type Metrics } from "../src/cycle/cycle-data";

test("abstention links only to a later completed report within the chosen cutoff", () => {
  const run = (runId: string, number: number, date: string, reportAvailable = true): CycleRun => ({
    runId,
    number,
    date,
    status: "succeeded",
    reportAvailable,
  });
  const runs = [
    run("prior", 1, "2025-11-07"),
    run("initial", 2, "2025-11-03"),
    run("same-day", 3, "2025-11-03"),
    run("follow", 4, "2025-11-06"),
    run("future", 5, "2025-11-10"),
    run("missing", 6, "2025-11-05", false),
  ];
  const decision: Decision = {
    id: "d",
    sessionId: "s",
    reason: "放弃",
    recordedAt: "2025-11-03",
    researchAsOf: runs[1]!.date,
    action: "abstain",
    runId: "initial",
  };
  expect(followups(runs, decision, "2025-11-07").map((r) => r.runId)).toEqual(["follow"]);
  expect(cycleHref("same/symbol&other")).toBe("#view=sessions&session=same%2Fsymbol%26other&panel=cycle");
});
test("a realized loss remains visible when historical marks cannot verify drawdown", () => {
  const totals = {
    pnl: -83,
    returnPct: -5.1875,
    realized: -83,
    fees: 8,
    holdingDays: 2,
    quantity: 0,
    marketValue: 0,
  };
  const m: Metrics = {
    asOf: "2025-11-07",
    period: { start: "2025-11-04", end: "2025-11-06" },
    status: "incomplete",
    strategies: [{ strategy: "甲", ...totals }],
    totals,
    methodology: {},
    equityPath: [],
    drawdown: { maxPct: null, status: "incomplete", peakDate: null, troughDate: null, peakBasis: null },
    issues: ["缺少持仓日行情"],
  };
  const html = renderToStaticMarkup(<CycleMetrics metrics={m} />);
  expect(html).toContain("-83 元");
  expect(html).toContain("数据不足");
  expect(html).toContain("缺少持仓日行情");
  expect(html).toContain("按策略核对盈亏");
  expect(html).not.toContain("0%");
  expect(renderToStaticMarkup(<CycleMetrics metrics={{ ...m, status: "no_trades" }} />)).toContain(
    "未记录实际成交",
  );
});
