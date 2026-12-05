import { expect, test } from "bun:test";
import { renderToStaticMarkup as render } from "react-dom/server";
import { DragonFacts, matchingDragon, type DragonSnapshot } from "../src/frameworks/DragonObservation";
import { DragonProgress } from "../src/frameworks/DragonView";
import { RetainedEvidence } from "../src/frameworks/RunFrameworkEvidence";
import { TriggerConditions } from "../src/frameworks/AutomaticResearch";
import { TriggerFacts } from "../src/frameworks/AutomaticTriggerEvidence";
import { instanceTitle } from "../src/frameworks/StockFrameworkInstances";

const day = "2026-12-02",
  symbol = "601398.SH",
  stateId = "receipt-a",
  observationId = "frozen-hash";
const identity = { symbol, stateId, ruleVersion: "rule", dataVersion: "raw", asOf: day };
const instance = {
  instanceId: "i",
  frameworkId: "dragon-tiger",
  symbol,
  samplingPeriod: "disclosure" as const,
  enabled: true,
};
const reason = {
  reason: "上榜原因一",
  buy: "10000",
  sell: null,
  net: null,
  buyLeader: "披露席位甲",
  seatBuyPct: 80,
  sellLeader: null,
  seatSellPct: null,
  seats: [],
};
const row = {
  date: day,
  listed: true,
  streak: null,
  streakAtLeast: 1,
  seatCoverage: "available" as const,
  reasons: [reason, { ...reason, reason: "上榜原因二" }],
};
const snapshot: DragonSnapshot = {
  ...identity,
  frameworkId: "dragon-tiger",
  samplingPeriod: "disclosure",
  source: "隔离验证",
  sourceRetrievedAt: day + "T15:30:00+08:00",
  availableAt: day + "T16:00:00+08:00",
  summary: { sessionCount: 1, listedDays: 1, lastListedDay: day, coverage: "listed" },
  snapshot: { rows: [row], raw: {}, sourceRef: {} },
};

test("reason-specific amounts and seat concentration keep missing fields and a left-censored streak visible", () => {
  const html = render(<DragonFacts value={snapshot} />);
  for (const text of [
    "上榜原因一",
    "上榜原因二",
    "10,000 元",
    "未提供",
    "80%",
    "披露席位甲",
    "至少 1 个开市日",
    "上游取得",
    "研究可见",
  ])
    expect(html).toContain(text);
  expect(html).not.toContain("20,000");
  for (const [coverage, message] of [
    ["empty", "席位接口返回零条"],
    ["unavailable", "席位资料缺失"],
  ] as const) {
    const page = render(
      <DragonFacts
        value={{
          ...snapshot,
          snapshot: { ...snapshot.snapshot, rows: [{ ...row, seatCoverage: coverage }] },
        }}
      />,
    );
    expect(page).toContain(message);
    expect(page).not.toContain("<meter");
  }
  const unlisted = render(
    <DragonFacts
      value={{
        ...snapshot,
        snapshot: {
          ...snapshot.snapshot,
          rows: [{ ...row, listed: false, reasons: [], seatCoverage: "not_applicable" }],
        },
      }}
    />,
  );
  expect(unlisted).toContain("返回 0 条上榜记录");
});
test("archived disclosure evidence rejects later dates and different versions or stocks", () => {
  expect(matchingDragon(snapshot, identity)).toBe(true);
  for (const override of [
    { asOf: "2026-12-01" },
    { dataVersion: "other" },
    { symbol: "600000.SH" },
    { ruleVersion: "other" },
    { stateId: "other" },
  ]) {
    expect(matchingDragon(snapshot, { ...identity, ...override })).toBe(false);
  }
  expect(
    matchingDragon(
      { ...snapshot, snapshot: { ...snapshot.snapshot, rows: [{ ...row, date: "2026-12-03" }] } },
      identity,
    ),
  ).toBe(false);
  const page = render(
    <RetainedEvidence
      symbol={symbol}
      cutoff={day}
      path="/archived/observations"
      data={{
        evidenceAsOf: day,
        coverage: "captured",
        frameworks: [{ ...identity, ...instance, t0: day, observationId }],
      }}
    />,
  );
  expect(page).toContain("查看本轮留存的龙虎榜与席位");
  expect(page).not.toContain("采集最近");
});
test("the disclosure instance offers listing events, and automation dimensions link to their immutable receipt", () => {
  expect(instanceTitle(instance)).toContain("龙虎榜");
  const form = render(<TriggerConditions ids={["i"]} instances={[instance]} onChange={() => {}} />);
  expect(form).toContain("龙虎榜上榜披露");
  expect(form).toContain("已披露记录修订");
  expect(form).not.toContain("笔级中枢");
  const id = { symbol, mode: "tushare" as const, sessionId: "sid", runId: "rid", asOf: day, eventId: "ev" };
  const trigger = {
    id: "ev",
    mode: id.mode,
    strategy: "披露",
    sourceObservationId: observationId,
    signal: {
      symbol,
      tradeDate: day,
      kind: "dragonListing",
      operation: "confirmed",
      confirmedAt: day,
      knownAt: day,
      sourceRef: { dataVersion: "v", objectId: "row" },
    },
    frameworks: [],
    dimensions: [
      {
        dimension: "funds",
        label: "资金",
        status: "captured",
        sources: [
          {
            sourceKind: "framework",
            observationId,
            instanceId: "i",
            asOf: day,
            source: "龙虎榜归档",
            evidence: observationId,
            summary: "当时的席位证据",
          },
        ],
      },
    ],
  };
  const html = render(
    <TriggerFacts
      identity={id}
      data={{ sessionId: "sid", anchorRunId: "rid", asOf: day, coverage: "captured", trigger }}
    />,
  );
  expect(html).toContain("查看触发时的披露");
  expect(html).not.toContain("task=undefined");
  const partial = render(
    <DragonProgress
      receipt={{
        symbol,
        asOf: day,
        state: "partial",
        completedDays: 10,
        totalDays: 10,
        reason: "席位权限不足",
      }}
    />,
  );
  expect(partial).toContain("10/10");
  expect(partial).toContain("席位权限不足");
  expect(partial).toContain("席位覆盖不全");
});
