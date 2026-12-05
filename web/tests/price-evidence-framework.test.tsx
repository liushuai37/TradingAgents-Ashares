import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { PriceFacts, type PriceSnapshot } from "../src/frameworks/PriceObservation";
import { instanceTitle, canTrigger, type FrameworkInstance } from "../src/frameworks/StockFrameworkInstances";
import { RetainedEvidence } from "../src/frameworks/RunFrameworkEvidence";

const instance: FrameworkInstance = {
  instanceId: "p",
  enabled: true,
  symbol: "601398.SH",
  frameworkId: "price-evidence",
  samplingPeriod: "1d",
  t0: "2006-10-27",
  operations: ["getSnapshot", "replay"],
};
const summary: PriceSnapshot["summary"] = {
  counts: { bars: 1 },
  observations: 3,
  missingCloses: 2,
  first: { date: "2026-11-30", close: 0.01 },
  last: { date: "2026-11-30", close: 0.01 },
  changePct: null,
  priceBasis: "unadjusted",
  currency: "CNY",
  complete: false,
  priceSource: "冻结日线",
  methodId: "price-evidence-review",
  methodVersion: "1.0.0",
  suspendedSessions: ["2026-12-01"],
  missingSessions: ["2026-12-02"],
  windowStart: "2026-11-26",
  windowEnd: "2026-12-02",
};
const value: PriceSnapshot = {
  symbol: "601398.SH",
  asOf: "2026-12-02",
  stateId: "id",
  frameworkId: "price-evidence",
  dataVersion: "hash",
  ruleVersion: "v1",
  summary,
  snapshot: {
    rows: [
      { date: "2026-11-30", close: 0.01, status: "observed" },
      { date: "2026-12-01", close: null, status: "suspended" },
      { date: "2026-12-02", close: null, status: "missing" },
    ],
  },
};

test("archived prices show actual window, unadjusted units, gaps and suspension without inventing zero prices", () => {
  const html = renderToStaticMarkup(<PriceFacts value={value} />);
  for (const item of [
    "七个自然日窗口",
    "未复权",
    "0.01",
    "窗口覆盖不完整",
    "数据不足",
    "停牌",
    "缺行情",
    "冻结日线",
  ])
    expect(html).toContain(item);
  expect(html).not.toContain("0%");
});
test("signal scope follows event capability and price evidence remains selectable as a research source", () => {
  expect(instanceTitle(instance)).toContain("日线行情证据复核");
  expect(canTrigger(instance)).toBe(false);
  expect(canTrigger({ ...instance, operations: undefined })).toBe(false);
  expect(canTrigger({ ...instance, frameworkId: "chanlun", operations: undefined })).toBe(true);
  expect(canTrigger({ ...instance, frameworkId: "other", operations: ["getEvents"] })).toBe(true);
  const html = renderToStaticMarkup(
    <RetainedEvidence
      data={{
        coverage: "captured",
        frameworks: [{ ...value, instanceId: "p", samplingPeriod: "1d", t0: "2006-10-27", summary }],
        evidenceAsOf: value.asOf,
      }}
      path="/original"
      symbol={value.symbol}
      cutoff={value.asOf}
    />,
  );
  expect(html).toContain("查看本轮留存的日线行情证据");
  expect(html).not.toContain("缠论");
});
