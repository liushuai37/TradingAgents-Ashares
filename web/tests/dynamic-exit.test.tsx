import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { DynamicExitEditor } from "../src/DynamicExitEditor";
import { ExitEvidence, ExitHistoryRow } from "../src/DynamicExit";
import {
  exitChange,
  type ExitData,
  type ExitDraft,
  type ExitEvaluation,
  type ExitRule,
} from "../src/dynamic-exit-data";
import { inRiskScope, riskPath } from "../src/risk-data";
import { ProposalReview } from "../src/SessionProposals";
const hex = "b".repeat(64),
  rev = "a".repeat(64),
  day = "2026-12-02",
  at = "2026-12-02T07:18:00.000000Z";
const scope = { mode: "offline" as const, symbol: "601398.SH", strategy: "工行/一号" };
const source = {
  runId: "run1",
  sessionId: "sid1",
  evidenceId: "e7",
  instanceId: hex,
  observationId: "obs1",
  reportDigest: rev,
  reportUrl: "#task=run1&view=report",
  runDate: day,
  reportedAt: at,
  asOf: day,
  dataVersion: "data-1",
  ruleVersion: "v1",
};
const rule: ExitRule = {
  id: "edit",
  revision: rev,
  cycleId: "cycle",
  sessionId: "sid1",
  recordedAt: at,
  instanceId: hex,
  condition: "channel_exit",
  frameworkId: "turtle",
  variant: "20-10",
  ruleVersion: "v1",
  seedStateId: hex,
  source,
  reason: "核对已留存的研究报告",
};
const data: ExitData = {
  ...scope,
  cycleId: "cycle",
  sessionId: "sid1",
  quantity: 100,
  positionVerified: true,
  asOf: day,
  knownAt: at,
  revision: rev,
  choices: [
    {
      instanceId: hex,
      frameworkId: "turtle",
      variant: "20-10",
      samplingPeriod: "1d",
      ruleVersion: "v1",
      stateId: hex,
      conditions: ["channel_exit", "protective_stop"],
    },
  ],
  rule,
  state: "matched",
  stateReason: null,
  lastEvaluation: null,
  history: [],
  nextOffset: null,
};
const draft: ExitDraft = {
  instanceId: hex,
  condition: "channel_exit",
  expectedRevision: rev,
  cycleId: "cycle",
  sourceMode: "report",
  runId: "run1",
  evidenceId: "e7",
  reason: " 重新确认依据 ",
};
test("only allowed instance conditions can be committed and a clear or manual edit drops prior report authorization", () => {
  expect(exitChange(draft, data.choices)).toEqual({
    instanceId: hex,
    condition: "channel_exit",
    reason: "重新确认依据",
    expectedRevision: rev,
    sourceRunId: "run1",
    sourceEvidenceId: "e7",
  });
  expect(exitChange({ ...draft, sourceMode: "manual" }, data.choices)).not.toHaveProperty("sourceRunId");
  expect(exitChange({ ...draft, instanceId: "", condition: "" }, [])).toEqual({
    instanceId: null,
    condition: null,
    expectedRevision: rev,
    reason: "重新确认依据",
  });
  expect(exitChange({ ...draft, evidenceId: "" }, data.choices)).not.toHaveProperty("sourceEvidenceId");
  for (const d of [
    { ...draft, runId: "" },
    { ...draft, sourceMode: "manual" as const, reason: " " },
    { ...draft, instanceId: "", condition: "" as const, reason: " " },
    { ...draft, reason: "字".repeat(1001) },
    { ...draft, condition: "turtle_exit" as const },
    { ...draft, instanceId: "old" },
  ])
    expect(() => exitChange(d, data.choices)).toThrow();
});
test("a report can be the sole basis without generating an operator note", () => {
  const body = exitChange({ ...draft, reason: "  " }, data.choices);
  expect(body).toMatchObject({ sourceRunId: source.runId, sourceEvidenceId: source.evidenceId, reason: "" });
  expect(() => exitChange({ ...draft, reason: "", runId: "" }, data.choices)).toThrow("已完成报告");
  const html = renderToStaticMarkup(<ExitHistoryRow row={{ ...rule, reason: "", type: "rule" }} />);
  expect(html).toContain("依据报告");
  expect(html).not.toContain("人工说明");
});
test("historical, unknown and closed positions remain read-only across dynamic data routes", () => {
  const frozen = { ...scope, cutoff: { asOf: day, knownAt: at } };
  for (const resource of ["exit-condition", "exit-condition/sources"] as const) {
    const q = new URL(riskPath(frozen, 20, resource), "http://localhost");
    expect(q.pathname).toEndWith(resource);
    expect(q.searchParams.get("knownAt")).toBe(at);
    expect(q.searchParams.get("asOf")).toBe(day);
    expect(q.searchParams.get("strategy")).toBe(scope.strategy);
  }
  expect(inRiskScope(data, frozen)).toBe(true);
  expect(inRiskScope({ ...data, knownAt: "2026-12-02T09:00:00Z" }, frozen)).toBe(false);
  for (const [d, s] of [
    [data, frozen],
    [{ ...data, positionVerified: false }, scope],
    [{ ...data, quantity: 0 }, scope],
  ] as const)
    expect(renderToStaticMarkup(<DynamicExitEditor data={d} scope={s} refresh={() => {}} />)).toBe("");
  expect(renderToStaticMarkup(<DynamicExitEditor data={data} scope={scope} refresh={() => {}} />)).toContain(
    "编辑动态退出条件",
  );
});
const event: ExitEvaluation = {
  id: "evaluation",
  revision: rev,
  cycleId: "cycle",
  sessionId: "sid1",
  state: "withdrawn",
  reason: "更正后撤回",
  checkedAt: at,
  asOf: day,
  alertId: "withdraw",
  relatedAlertId: "first-alert",
  observation: {
    stateId: hex,
    frameworkId: "turtle",
    asOf: day,
    dataVersion: "frozen-v1",
    ruleVersion: "v1",
  },
  event: {
    operation: "withdrawn",
    eventId: "original-event",
    tradeDate: day,
    before: { reason: "channel_exit", price: 23, unitsBefore: 4, unitsAfter: 0 },
  },
};
test("latest and historical evaluations list each unverified trading day, including alongside an alert", () => {
  const days = ["2026-11-26", "2026-11-27"];
  const evaluation = { ...event, state: "matched" as const, unverifiedDays: days };
  const latest = renderToStaticMarkup(<ExitEvidence evaluation={evaluation} />);
  const history = renderToStaticMarkup(
    <ExitHistoryRow row={{ ...evaluation, type: "alert", recordedAt: at }} />,
  );
  for (const html of [latest, history]) {
    expect(html).toContain("缺少当时可核验的归档");
    expect(html).toContain(days.join("、"));
    expect(html).toContain("报警编号");
  }
  for (const unverifiedDays of [undefined, []]) {
    expect(renderToStaticMarkup(<ExitEvidence evaluation={{ ...event, unverifiedDays }} />)).not.toContain(
      "缺少当时可核验的归档",
    );
  }
});
test("withdrawals keep the original alert, point-in-time observation, adjusted research price and original report", () => {
  const html = renderToStaticMarkup(<ExitEvidence evaluation={event} />);
  for (const key of [
    "first-alert",
    "original-event",
    "已撤回",
    "后复权策略价格 23 元",
    "4 → 0",
    day,
    "frozen-v1",
    "projection=full",
    hex,
  ])
    expect(html).toContain(key);
  const saved = renderToStaticMarkup(<ExitHistoryRow row={{ ...rule, type: "rule" }} />);
  for (const key of [
    "通道退出",
    "依据报告",
    "task=run1&amp;view=report",
    "e7",
    "/api/research/sessions/sid1/runs/run1/frameworks/",
  ])
    expect(saved).toContain(key);
});
test("pending conversation proposal shows changes, scope, report basis and a confirmation action", () => {
  const item = {
    id: "proposal",
    sessionId: "sid1",
    runId: "r2",
    operation: "set_dynamic_exit" as const,
    status: "pending" as const,
    payload: { ...scope, ...rule, source, expectedRevision: rev, asOf: day },
    requestedAt: at,
    expiresAt: at,
    decidedAt: null,
    resultId: null,
  };
  const html = renderToStaticMarkup(
    <ProposalReview item={item} scope="sid1" archived={false} pending={false} decide={() => {}} />,
  );
  for (const key of ["通道退出", "查看条件依据报告", "确认动态退出条件调整", "工行/一号", "来源证据", "e7"])
    expect(html).toContain(key);
});
