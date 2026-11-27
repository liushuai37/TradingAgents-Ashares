import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { EventEnvelope } from "../../src/contracts/events";
import { submissionIntent } from "../src/research-config";
import { sample, workspacePage } from "../src/task-data";
import { ExtensionEvidence, WorkflowProgress } from "../src/WorkflowDetails";
import { type Workflow, workflowRestriction } from "../src/workflow-data";

const review: Workflow = {
  id: "price-review",
  label: "行情证据复核",
  version: "1.0.0",
  description: "核验实际行情证据",
  scope: "stock",
  minSteps: 4,
  supportsAttachments: false,
  tools: ["audit_price_series"],
  roles: [],
  skills: [],
  hooks: [],
  nodes: [
    { id: "audit", label: "核验行情", tool: "audit_price_series" },
    { id: "report", label: "生成报告" },
  ],
};
test("workflow selection is serialized, scoped to stock snapshots and respects the task budget", () => {
  const intent = submissionIntent({ ...sample, workflowId: review.id });
  assert.equal(JSON.parse(intent.body).workflowId, review.id);
  assert.notEqual(submissionIntent(sample, intent).key, intent.key);
  assert.equal(workspacePage("workflows", true), "workflows");
  assert.equal(workflowRestriction(review, sample), "");
  assert.match(workflowRestriction(review, { ...sample, symbol: "A股市场" }), /个股/);
  for (const attachment of [{ comparisonId: "x" }, { marketId: "x" }])
    assert.match(workflowRestriction(review, { ...sample, ...attachment }), /快照/);
  assert.match(workflowRestriction(review, sample, 3), /4/);
  assert.equal(workflowRestriction(review, sample, 4), "");
});
test("the stored workflow shows observed evidence without reconstructing missing historical events", () => {
  const html = renderToStaticMarkup(
    <WorkflowProgress workflow={review} status="succeeded" events={[]} onEvidence={() => {}} />,
  );
  assert.ok(html.includes("核验行情"));
  assert.ok(!html.includes("e1"));
  assert.ok(html.includes("尚无调用记录"));
  const common = { v: 1, session: "s", ts: "2026-11-20T00:00:00Z", run: "a" } as const;
  const events: EventEnvelope[] = [
    {
      ...common,
      seq: 1,
      event: {
        type: "tool.called",
        call: "c1",
        kind: "compute",
        name: "audit_price_series",
        args: {},
        label: "核验",
      },
    },
    {
      ...common,
      seq: 2,
      event: { type: "tool.completed", call: "c1", evidence: "e7", chars: 9, summary: "核验完成" },
    },
  ];
  const actual = renderToStaticMarkup(
    <WorkflowProgress workflow={review} events={events} status="running" onEvidence={() => {}} />,
  );
  assert.match(actual, /已返回/);
  assert.match(actual, />e7<\/button>/);
  const data = renderToStaticMarkup(
    <ExtensionEvidence
      item={{
        evidence: "e1",
        tool: "audit_price_series",
        source: "Tushare",
        summary: "有效报价 0 条",
        inputs: ["e2"],
        payload: { count: 0, last: null },
      }}
    />,
  );
  assert.match(data, /有效报价 0 条/);
  assert.match(data, />e2<\/code>/);
  assert.ok(data.includes("null") && data.includes("count"));
});
