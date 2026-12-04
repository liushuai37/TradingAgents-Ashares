import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import manifest from "../../src/extensions/catalog.json";
import { MethodReadout } from "../src/MethodReadout";
import { methodForSeries, methodOverlay } from "../src/method-overlays";
import { sample } from "../src/task-data";
import { selectWorkflow, workflowRestriction } from "../src/workflow-data";

const result = {
  method: "chan-theory",
  version: "1.0.0",
  symbol: "600519.SH",
  asOf: "2026-11-20",
  period: "1d",
  priceBasis: "unadjusted",
  evidenceIds: ["e1"],
  summary: "样本内确认一处顶分型",
  notes: ["日线"],
  details: {},
  overlays: [
    {
      id: "peak",
      kind: "point",
      label: "顶分型",
      points: [{ date: "2026-11-18", price: 120 }],
      confirmedAt: "2026-11-19",
      evidenceIds: ["e1"],
    },
  ],
  signals: [
    {
      id: "s",
      label: "观察",
      direction: "neutral",
      date: "2026-11-18",
      confirmedAt: "2026-11-19",
      invalidation: "收盘越界",
      evidenceIds: ["e1"],
    },
  ],
} as const;
const item = {
  evidence: "e2",
  tool: "analyze_chan",
  source: "规则",
  summary: "",
  inputs: ["e1"],
  payload: result,
};
const series = { evidence: "e1", symbol: "600519.SH", priceBasis: "unadjusted", asOf: "2026-11-20" };
test("selecting a market workflow scopes fresh research and preserves pinned input", () => {
  const flow = {
    ...manifest.workflows[0]!,
    id: "sector-rotation",
    scope: "market",
    supportsAttachments: false,
  };
  assert.match(workflowRestriction(flow, sample), /市场/);
  const applied = selectWorkflow(sample, flow);
  assert.equal(applied.symbol, "A股市场");
  assert.equal(applied.workflowId, flow.id);
  assert.equal(selectWorkflow({ ...sample, comparisonId: "p" }, flow).symbol, sample.symbol);
});
test("only the originating symbol, basis and price evidence receive a research overlay", () => {
  const found = methodForSeries(item, series);
  assert.ok(found);
  assert.equal(methodForSeries({ ...item, payload: {} }, series), undefined);
  for (const mismatch of [{ evidence: "e9" }, { symbol: "000001.SZ" }, { priceBasis: "qfq" }])
    assert.equal(methodForSeries(item, { ...series, ...mismatch }), undefined);
  const overlay = methodOverlay(found.overlays[0]!, item.evidence);
  assert.equal(overlay.groupId, "method-evidence");
  assert.equal(overlay.points?.[0]?.timestamp, Date.parse("2026-11-18T00:00:00+08:00"));
  assert.equal(overlay.points?.[0]?.value, 120);
  const html = renderToStaticMarkup(<MethodReadout result={found} onEvidence={() => {}} />);
  for (const label of ["收盘越界", "2026-11-19", "2026-11-18", "e1"]) assert.ok(html.includes(label), label);
});
