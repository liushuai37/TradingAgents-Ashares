import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RiskReading, RiskHistoryRows, RiskEditor } from "../src/PositionRisk";
import { ProposalReview } from "../src/SessionProposals";
import { riskChange, riskHref, parseRisk, riskPath, type RiskData } from "../src/risk-data";
const scope = { mode: "offline" as const, symbol: "601398.SH", strategy: "策略甲 & 原始" };
const cutoff = { asOf: "2026-12-02", knownAt: "2026-12-02T09:03:04.123456Z" };
const revision = "a".repeat(64);
const stored = {
  id: "edit",
  revision,
  cycleId: "lot-1",
  sessionId: "session-1",
  stopLoss: "9.12",
  takeProfit: null,
  reason: "复核退出价格",
  recordedAt: cutoff.knownAt,
};
const data: RiskData = {
  ...scope,
  ...cutoff,
  cycleId: "lot-1",
  sessionId: "session-1",
  quantity: 100,
  positionVerified: true,
  revision,
  rule: stored,
  state: "stop_loss",
  stateReason: null,
  lastEvaluation: null,
  nextOffset: null,
  history: [],
};
const quote = {
  price: "9.10",
  quotedAt: cutoff.knownAt,
  date: cutoff.asOf,
  kind: "minute",
  source: "shared-java",
  dataVersion: "published",
  releaseId: 52,
};
test("stock, strategy and knowledge time survive encoded links; partial historical scopes fail closed", () => {
  const fixed = { ...scope, cutoff };
  const hash = riskHref(fixed, "#view=monitor&snapshot=s");
  expect(parseRisk(new URLSearchParams(hash.slice(1)))).toEqual(fixed);
  const api = new URL(riskPath(fixed, 20), "http://localhost");
  expect(api.searchParams.get("knownAt")).toBe(cutoff.knownAt);
  expect(api.searchParams.get("strategy")).toBe(scope.strategy);
  expect(parseRisk(new URLSearchParams("mode=offline&symbol=601398.SH&asOf=2026-12-02"))).toBeNull();
  expect(riskHref(scope, "https://other.test")).not.toContain("back=");
  expect(riskPath(scope)).not.toContain("knownAt");
});
test("edits accept partial rules and clear actions; preserve fixed precision and validate crossovers", () => {
  const base = { expectedRevision: revision, reason: " 操作说明 ", stopLoss: "", takeProfit: "9.9000" };
  expect(riskChange(base)).toEqual({ ...base, reason: "操作说明", stopLoss: null });
  expect(riskChange({ ...base, takeProfit: "" }).takeProfit).toBeNull();
  expect(
    riskChange({ ...base, stopLoss: "999999999999.9998", takeProfit: "999999999999.9999" }).stopLoss,
  ).toBe("999999999999.9998");
  for (const patch of [
    { stopLoss: "0" },
    { stopLoss: "9.9" },
    { stopLoss: "10" },
    { stopLoss: "-1" },
    { stopLoss: "9.00001" },
    { reason: " " },
    { stopLoss: "1e-2" },
  ])
    expect(() => riskChange({ ...base, ...patch })).toThrow();
});
test("historical, closed and unknown positions have no editor; archived revisions and alerts retain direct evidence", () => {
  const editor = (d: RiskData, frozen = false) =>
    renderToStaticMarkup(
      <RiskEditor scope={frozen ? { ...scope, cutoff } : scope} data={d} refresh={() => {}} />,
    );
  expect(editor(data)).toContain("编辑止盈止损");
  for (const [d, frozen] of [
    [data, true],
    [{ ...data, positionVerified: false }, false],
    [{ ...data, quantity: 0 }, false],
  ] as const)
    expect(editor(d, frozen)).not.toContain("编辑止盈止损");
  const html = renderToStaticMarkup(
    <RiskHistoryRows
      rows={[
        { ...stored, type: "rule" },
        {
          ...stored,
          type: "alert",
          id: "alert1",
          kind: "stop_loss",
          threshold: "9.12",
          quote,
          quantity: 100,
        },
      ]}
    />,
  );
  for (const value of [
    "止损报警",
    "9.12 元",
    "9.10 元",
    "行情发布号 52",
    "published",
    revision,
    "lot-1",
    "session-1",
  ])
    expect(html).toContain(value);
  const reading = renderToStaticMarkup(
    <RiskReading
      data={{ ...data, positionVerified: false, state: "waiting_quote", stateReason: "成交时间未记录" }}
    />,
  );
  expect(reading).toContain("持仓数量待核实");
  expect(reading).toContain("成交时间未记录");
});
test("human proposal review presents old and new thresholds, opposite side, scope, reason and original revision", () => {
  const item = {
    id: "p",
    sessionId: "s",
    runId: "r",
    operation: "set_stop_loss" as const,
    status: "pending" as const,
    requestedAt: cutoff.knownAt,
    expiresAt: cutoff.knownAt,
    decidedAt: null,
    resultId: null,
    payload: {
      ...scope,
      asOf: cutoff.asOf,
      cycleId: "lot-1",
      expectedRevision: revision,
      previousPrice: "9.1",
      price: null,
      stopLoss: null,
      takeProfit: "10.2",
      reason: "撤销止损",
    },
  };
  const html = renderToStaticMarkup(
    <ProposalReview item={item} scope="s" archived={false} pending={false} decide={() => {}} />,
  );
  for (const value of ["止损价调整", "9.1 元", "未设置", "10.2 元", revision, "撤销止损", "确认止损价调整"])
    expect(html).toContain(value);
  expect(html).not.toContain("入账记录编号");
});
